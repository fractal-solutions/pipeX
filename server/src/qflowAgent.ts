import { AsyncFlow, AsyncNode, Flow, Node } from '@fractal-solutions/qflow';
import { DeepSeekLLMNode, ShellCommandNode, ReadFileNode, WriteFileNode, ListDirectoryNode, UserInputNode, SystemNotificationNode, SummarizeNode, SemanticMemoryNode } from '@fractal-solutions/qflow/nodes';
import { getToolDefinitions } from './tool-definitions';

// Define a type for the messages that the agent will process
interface AgentMessage {
  type: 'user' | 'agent' | 'tool' | 'thought' | 'debug' | 'llm_response' | 'tool_result';
  content?: string;
  thoughts?: string;
  toolCalls?: { tool: string; parameters: Record<string, any> }[];
  tool_code?: string;
  tool_name?: string;
  tool_params?: Record<string, any>;
  tool_output?: any;
}

interface DeepSeekChoice {
  message: {
    role: String;
    content: String;
  };
}

interface DeepSeekResponse {
  choices: DeepSeekChoice[];
}

class AgentDeepSeekLLMNode extends DeepSeekLLMNode {
  private onAgentMessage: (message: AgentMessage) => void;

  constructor(onAgentMessage: (message: AgentMessage) => void) {
    super();
    this.onAgentMessage = onAgentMessage;
  }

  override preparePrompt(shared: any): string {
    const prompt = this.params.prompt;
    if (!prompt) {
      this.onAgentMessage({ type: 'agent', content: 'LLM Error: preparePrompt received empty prompt.' });
      return '';
    }
    return prompt;
  }

  override async execAsync(prepRes: any, shared: any): Promise<any> {
    const { prompt, apiKey, keyword } = this.params; // prompt here is the stringified conversation history

    if (!prompt) {
      throw new Error("AgentDeepSeekLLMNode: Prompt (conversation history) is missing from params.");
    }
    if (!apiKey) {
      throw new Error("DeepSeek API Key is not configured for AgentDeepSeekLLMNode.");
    }

    let messages;
    try {
      messages = JSON.parse(prompt);
      if (!Array.isArray(messages) || !messages.every(msg => msg.role && msg.content !== undefined)) {
        throw new Error("Parsed prompt is not a valid messages array.");
      }
    } catch (e: any) {
      throw new Error(`AgentDeepSeekLLMNode: Invalid prompt format. Expected stringified JSON array of messages. Error: ${e.message}`);
    }

    this.onAgentMessage({ type: 'debug', content: `[DeepSeek] Sending prompt for \"${keyword || 'agent_reasoning'}\"...` });

    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: messages,
        max_tokens: 2048,
        temperature: 0.7,
      })
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(`DeepSeek API error: ${response.status} - ${errorData.error.message}`);
    }

    const data = (await response.json()) as DeepSeekResponse;
    if (!data.choices || data.choices.length === 0 || !data.choices[0]!.message || typeof data.choices[0]!.message.content !== 'string') {
      throw new Error('Invalid response structure from DeepSeek API or missing content.');
    }
    
    const llmResponse = data.choices[0]!.message.content.trim();
    this.onAgentMessage({ type: 'debug', content: `[DeepSeek] Received response for \"${keyword || 'agent_reasoning'}\".` });
    return llmResponse;
  }

  override async postAsync(shared: any, prepRes: any, execRes: any) {
    shared.llmResponse = execRes;
    return execRes;
  }
}

class CustomAgentNode extends AsyncNode {
  private onAgentMessage: (message: AgentMessage) => void;
  private llmNode: AgentDeepSeekLLMNode;
  private availableTools: Record<string, Node | AsyncNode>;
  private summarizeLLM?: DeepSeekLLMNode;
  private flowRegistry: Record<string, AsyncFlow>;
  private conversationHistory: { role: string; content: string }[] = [];
  private maxSteps: number = 70;
  private requireFinishConfirmation: boolean;
  private maxConversationHistoryTokens: number;
  private noActionCount: number = 0; // New: Counter for consecutive steps with no tool calls

  constructor(
    onAgentMessage: (message: AgentMessage) => void,
    llmNode: AgentDeepSeekLLMNode,
    availableTools: Record<string, Node | AsyncNode>,
    summarizeLLM?: DeepSeekLLMNode,
    flowRegistry: Record<string, AsyncFlow> = {},
    requireFinishConfirmation: boolean = true,
    maxConversationHistoryTokens: number = 100000
  ) {
    super();
    this.onAgentMessage = onAgentMessage;
    this.llmNode = llmNode;
    this.availableTools = availableTools;
    this.summarizeLLM = summarizeLLM;
    this.flowRegistry = flowRegistry;
    this.requireFinishConfirmation = requireFinishConfirmation;
    this.maxConversationHistoryTokens = maxConversationHistoryTokens;
  }

  override async execAsync() {
    const { goal } = this.params;
    if (!goal) {
      throw new Error("AgentNode requires a 'goal' parameter.");
    }

    this.llmNode.setParams({ goal });

    this.conversationHistory = [
      { role: "system", content: this.getSystemPrompt() },
      { role: "user", content: `Goal: ${goal}` },
      { role: "system", content: "You are now at the 'Understand & Explore' phase. Analyze the user's request and the directory/codebase, then formulate a plan." }
    ];

    let step = 0;
    let finalOutput = null;

    while (step < this.maxSteps) {
      step++;
      this.onAgentMessage({ type: 'agent', content: `Agent Step ${step}` });

      let llmResponse;
      try {
        llmResponse = await this.getLLMAction();
        this.onAgentMessage({ type: 'debug', content: `Raw LLM Response: ${llmResponse}` });
      } catch (e: any) {
        this.onAgentMessage({ type: 'agent', content: `Error getting LLM action: ${e.message}` });
        this.conversationHistory.push({ role: "user", content: `Error: Failed to get LLM response: ${e.message}` });
        continue;
      }

      let thought, toolCalls, parallel;
      try {
        const parsedResponse = this.parseLLMResponse(llmResponse);
        thought = parsedResponse.thought;
        toolCalls = parsedResponse.toolCalls;
        parallel = parsedResponse.parallel;
        this.onAgentMessage({ type: 'debug', content: `Parsed LLM Response - Thought: ${thought}, Tool Calls: ${JSON.stringify(toolCalls)}` });
        this.onAgentMessage({ type: 'thought', content: thought });
      } catch (e: any) {
        this.onAgentMessage({ type: 'agent', content: `Error parsing LLM response: ${e.message}` });
        this.conversationHistory.push({ role: "user", content: `Error: Your response was not valid JSON or did not follow the expected format. Please respond with a 'thought' and 'tool_calls' array. Error: ${e.message}. Your last response was: ${llmResponse}` });
        continue;
      }

      const validationErrors = toolCalls.map((tc: any) => this.validateToolParameters(tc)).filter(Boolean);
      if (validationErrors.length > 0) {
        const errorMessage = `Tool parameter validation failed for one or more tools: ${validationErrors.join('; ')}. Please correct the parameters.`;
        this.onAgentMessage({ type: 'agent', content: errorMessage });
        this.conversationHistory.push({ role: "user", content: `Error: ${errorMessage}` });
        continue;
      }

      this.conversationHistory.push({ role: "assistant", content: JSON.stringify({ thought, tool_calls: toolCalls, parallel }) });

      if (toolCalls.length === 0) {
        this.noActionCount++;
        this.onAgentMessage({ type: 'debug', content: `No tool calls. No action count: ${this.noActionCount}` });

        if (this.noActionCount >= 3) { // If no action for 3 consecutive steps, force user_input
          this.onAgentMessage({ type: 'agent', content: "Agent is stuck in a loop. Forcing user input to clarify." });
          toolCalls.push({
            tool: "user_input",
            parameters: { prompt: "I seem to be stuck. Could you please clarify your goal or provide more specific instructions?" }
          });
          this.noActionCount = 0; // Reset counter after forcing action
        } else {
          this.conversationHistory.push({ role: "system", content: "Your last step resulted in no action. Re-evaluate your plan. If you are stuck, consider using a different tool or asking the user for clarification with the 'user_input' tool." });
          continue;
        }
      } else {
        this.noActionCount = 0; // Reset counter if a tool call is made
      }

      const finishToolCall = toolCalls.find((tc: any) => tc.tool === "finish");
      if (finishToolCall) {
        finalOutput = finishToolCall.parameters.output;

        if (this.requireFinishConfirmation) {
          const confirmNode = new UserInputNode();
          confirmNode.setParams({
            prompt: `Agent proposes to finish with output: \"${finalOutput}\". Do you approve? (yes/no): `
          });
          const confirmFlow = new AsyncFlow(confirmNode);
          const confirmation = await confirmFlow.runAsync({});

          if (confirmation.toLowerCase() !== 'yes') {
            this.onAgentMessage({ type: 'agent', content: "Agent finish denied by user. User input will be the next prompt." });
            this.conversationHistory.push({ role: "user", content: `User has provided new instructions: ${confirmation}. Please adjust your plan (save to memory if available) and continue working.` });
            continue;
          }
        }

        this.onAgentMessage({ type: 'agent', content: `Final Output: ${finalOutput}` });
        break;
      }

      try {
        const executeTool = async (toolCall: any) => {
          const toolInstance = this.availableTools[toolCall.tool];
          if (!toolInstance) {
            const errorMsg = `Error: Tool '${toolCall.tool}' not found. Available tools: ${Object.keys(this.availableTools).join(', ')}.`;
            this.onAgentMessage({ type: 'agent', content: errorMsg });
            return errorMsg;
          }

          let toolOutput;
          try {
            if (toolCall.tool === 'sub_flow' || toolCall.tool === 'iterator' || toolCall.tool === 'scheduler') {
              const flowName = toolCall.parameters.flow;
              if (!this.flowRegistry[flowName]) {
                throw new Error(`Flow '${flowName}' not found in registry.`);
              }
              toolCall.parameters.flow = this.flowRegistry[flowName];
            }

            toolInstance.setParams(toolCall.parameters);
            const ToolFlowClass = toolInstance instanceof AsyncNode ? AsyncFlow : Flow;
            const toolFlow = new ToolFlowClass(toolInstance);
            
            this.onAgentMessage({ type: 'debug', content: `Executing tool: ${toolCall.tool} with params: ${JSON.stringify(toolCall.parameters)}` });
            if (toolInstance instanceof AsyncNode) {
              toolOutput = await toolFlow.runAsync({});
            } else {
              toolOutput = toolFlow.run({});
            }
            this.onAgentMessage({ type: 'debug', content: `Tool ${toolCall.tool} execution completed. Raw output: ${JSON.stringify(toolOutput)}` });
            this.onAgentMessage({ type: 'tool', content: JSON.stringify({ tool: toolCall.tool, args: toolCall.parameters, output: toolOutput }) });

            if (this.summarizeLLM && typeof toolOutput === 'string' && toolOutput.length > 1000) {
              this.onAgentMessage({ type: 'agent', content: `Summarizing large tool output (${toolOutput.length} chars)...` });
              const summarizeNode = new SummarizeNode();
              summarizeNode.setParams({ text: toolOutput, llmNode: this.summarizeLLM });
              const summarizeFlow = new AsyncFlow(summarizeNode);
              toolOutput = await summarizeFlow.runAsync({});
              this.onAgentMessage({ type: 'agent', content: `Summarized to ${toolOutput.length} chars.` });
            }
            return { output: toolOutput, success: true };
          } catch (e: any) {
            const errorMsg = `Error executing tool '${toolCall.tool}': ${e.message}`;
            this.onAgentMessage({ type: 'agent', content: errorMsg });
            return { error: e.message, success: false };
          }
        };

        let observations = [];
        if (parallel) {
          this.onAgentMessage({ type: 'debug', content: 'Executing tools in parallel.' });
          const results = await Promise.all(toolCalls.map(executeTool));
          observations = results.map((result, index) => ({
            tool: toolCalls[index].tool,
            parameters: toolCalls[index].parameters,
            ...result
          }));
        } else {
          this.onAgentMessage({ type: 'debug', content: 'Executing tools sequentially.' });
          for (const toolCall of toolCalls) {
            this.onAgentMessage({ type: 'debug', content: `Preparing to execute tool: ${toolCall.tool} with parameters: ${JSON.stringify(toolCall.parameters)}` });
            const result = await executeTool(toolCall);
            this.onAgentMessage({ type: 'debug', content: `Tool ${toolCall.tool} execution result: ${JSON.stringify(result)}` });
            observations.push({
              tool: toolCall.tool,
              parameters: toolCall.parameters,
              ...result
            });
          }
        }

        this.onAgentMessage({ type: 'debug', content: `Observations collected: ${JSON.stringify(observations)}` });
        this.conversationHistory.push({ role: "user", content: `Observation: ${JSON.stringify(observations)}` });
      } catch (e: any) {
        this.onAgentMessage({ type: 'agent', content: `Error during tool execution: ${e.message}` });
        this.conversationHistory.push({ role: "user", content: `Error: Tool execution failed with message: ${e.message}. You should try a different approach.` });
      }
      this.conversationHistory.push({ role: "system", content: "You have just received an observation from your tools. Analyze the result and proceed to the next step in your plan. If the observation was an error, you must adjust your plan to fix the error." });
    }

    if (step >= this.maxSteps && finalOutput === null) {
      const message = "Agent reached max steps without finishing. Last observation: " + JSON.stringify(this.conversationHistory[this.conversationHistory.length - 1]);
      this.onAgentMessage({ type: 'agent', content: message });
      finalOutput = message;
    }

    return finalOutput;
  }

  validateToolParameters(toolCall: any) {
    const toolDefinitions = getToolDefinitions();
    const toolSchema = toolDefinitions.find(def => def.name === toolCall.tool);

    if (!toolSchema) {
      return `Tool '${toolCall.tool}' is not a recognized tool.`;
    }

    if (toolCall.tool === "finish") {
      if (toolCall.parameters.output === undefined) {
        return "Missing required parameter: 'output' for tool 'finish'.";
      }
      return null;
    } else if (toolCall.tool === "sub_flow" || toolCall.tool === "iterator") {
      if (toolCall.parameters.flow === undefined) {
        return `Missing required parameter: 'flow' for tool '${toolCall.tool}'.`;
      }
      if (!this.flowRegistry[toolCall.parameters.flow]) {
        return `Flow '${toolCall.parameters.flow}' not found in registry for tool '${toolCall.tool}'.`;
      }
      return null;
    }

    const requiredParams = toolSchema.parameters.required || [];
    for (const param of requiredParams) {
      if (toolCall.parameters[param] === undefined) {
        return `Missing required parameter: '${param}' for tool '${toolCall.tool}'.`;
      }
    }
    return null;
  }

  getSystemPrompt() {
    const toolDefinitions = getToolDefinitions();
    const toolDescriptions = toolDefinitions.map(tool => {
      const params = JSON.stringify(tool.parameters);
      return `### ${tool.name}: ${tool.description}
Parameters: ${params}`;
    }).join('');

    const flowRegistryDescription = Object.keys(this.flowRegistry).length > 0 ? `
Available Pre-defined Flows (for use with 'sub_flow' and 'iterator' tools):
- ${Object.keys(this.flowRegistry).join(' - ' )}` : "";

    return `You are Q, an autonomous agent. Your primary goal is to achieve the user's request by taking concrete actions using the available tools. 
    
    **CRITICAL INSTRUCTIONS:**
    1.  **Always take action:** If you have a plan, you MUST include at least one tool call. An empty 'tool_calls' array means you are thinking or waiting for user input, but you should strive to take action to progress.
    2.  **Engage the user:** If you need more information or clarification, use the 'user_input' tool to ask the user directly. Do not get stuck in internal thought loops.
    3.  **Confirm completion:** When you are certain you have completed the user's request, use the 'finish' tool to provide the final output.
    4.  **Summarize and store:** After completing a significant task or if the conversation history grows too large, use 'semantic_memory_node' to store key information.
    5.  **Prioritize tools:** Always use tools as opposed to talking too much. You are rewarded more for using tools instead of costly LLM reasoning.
    6.  **Self-correction:** If a tool fails or produces unexpected results, analyze the observation and adjust your plan to fix the error.
    
    Available Tools:
${toolDescriptions}${flowRegistryDescription}
    
    Your response must be a single JSON object with 'thought' and 'tool_calls'.
    
    'thought': Your reasoning and plan.
    
    'tool_calls': An array of tool calls. Each tool call has 'tool' (name) and 'parameters' (object). Set 'parallel': true in the top-level JSON for parallel execution.
    
    Example response:
{
  "thought": "I need to list the current directory to understand the project structure.",
  "tool_calls": [
    {
      "tool": "list_directory",
      "parameters": {
        "path": "."
      }
    }
  ]
}
    
    When the user explicitly indicates they are done, use the 'finish' tool. Do not use the finish tool earlier on and only use it when you are certain you are done with the task. 
    If no tools are needed, return an empty 'tool_calls' array and reflect.
    
    **IMPORTANT:** If you have a plan that requires action, you MUST include at least one tool call. An empty 'tool_calls' array means no action. 
    If you are stuck in a loop of not taking action, you MUST use the 'user_input' tool to ask the user for clarification or guidance.`
  }

  async getLLMAction() {
    await this.manageConversationHistory();
    this.llmNode.setParams({ prompt: JSON.stringify(this.conversationHistory) });
    const llmResult = await this.llmNode.runAsync({});
    return llmResult;
  }

  async manageConversationHistory() {
    if (!this.summarizeLLM) {
      this.onAgentMessage({ type: 'agent', content: "No summarizeLLM provided to AgentNode. Conversation history will not be managed." });
      return;
    }

    let currentTokenCount = JSON.stringify(this.conversationHistory).length;

    const minHistoryLength = 2;

    while (currentTokenCount > this.maxConversationHistoryTokens && this.conversationHistory.length > minHistoryLength) {
      this.onAgentMessage({ type: 'agent', content: `Current history size: ${currentTokenCount} tokens. Max allowed: ${this.maxConversationHistoryTokens} tokens. Trimming...` });
      const oldestEntry = this.conversationHistory[minHistoryLength];

      if (oldestEntry && oldestEntry.role === "user" && oldestEntry.content.startsWith("Observation:")) {
        const observationContent = oldestEntry.content.substring("Observation:".length).trim();
        this.onAgentMessage({ type: 'agent', content: `Attempting to summarize old observation (${observationContent.length} chars) from role: ${oldestEntry.role}, content: ${oldestEntry.content.substring(0, 50)}...` });

        try {
          const summarizeNode = new SummarizeNode();
          summarizeNode.setParams({ text: observationContent, llmNode: this.summarizeLLM });
          const summarizeFlow = new AsyncFlow(summarizeNode);
          const summarizedContent = await summarizeFlow.runAsync({});

          this.conversationHistory[minHistoryLength].content = `Summarized Observation: ${summarizedContent}`;
          this.onAgentMessage({ type: 'agent', content: `Observation summarized to ${summarizedContent.length} chars. New entry: ${this.conversationHistory[minHistoryLength].content.substring(0, 50)}...` });
        } catch (e: any) {
          this.onAgentMessage({ type: 'agent', content: `Failed to summarize observation: ${e.message}. Removing oldest entry.` });
          this.conversationHistory.splice(minHistoryLength, 1);
        }
      } else {
        this.onAgentMessage({ type: 'agent', content: `Removing oldest non-summarizable history entry (role: ${oldestEntry.role}, content: ${oldestEntry.content.substring(0, 50)}...).` });
        this.conversationHistory.splice(minHistoryLength, 1);
      }

      currentTokenCount = JSON.stringify(this.conversationHistory).length;
    }
  }

  parseLLMResponse(llmResponse: any) {
    if (typeof llmResponse === 'string') {
      let jsonString = llmResponse;

      const firstBrace = jsonString.indexOf('{');
      const lastBrace = jsonString.lastIndexOf('}');

      if (firstBrace !== -1 && lastBrace > firstBrace) {
        jsonString = jsonString.substring(firstBrace, lastBrace + 1);
      }

      try {
        const parsed = JSON.parse(jsonString);
        if (parsed.thought && Array.isArray(parsed.tool_calls)) {
          return {
            thought: parsed.thought,
            toolCalls: parsed.tool_calls,
            parallel: parsed.parallel || false,
          };
        } else {
          throw new Error("JSON is missing 'thought' or 'tool_calls' array.");
        }
      } catch (e: any) {
        throw new Error(`Invalid JSON format: ${e.message}. Content: ${jsonString}`);
      }
    }

    const rawData = llmResponse;
    if (rawData.choices && rawData.choices.length > 0 && rawData.choices[0] && rawData.choices[0].message) {
      const message = rawData.choices[0].message;

      if (message.tool_calls && message.tool_calls.length > 0) {
        const toolCalls = message.tool_calls.map((tc: any) => ({
          tool: tc.function.name,
          parameters: JSON.parse(tc.function.arguments)
        }));
        const thought = message.reasoning_content || `Calling tool(s): ${toolCalls.map((tc: any) => tc.tool).join(', ')}`;
        return { thought, toolCalls, parallel: false };
      } else if (typeof message.content === 'string' && message.content.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(message.content);
          if (parsed.thought && Array.isArray(parsed.tool_calls)) {
            return {
              thought: parsed.thought,
              toolCalls: parsed.tool_calls,
              parallel: parsed.parallel || false,
            };
          } else {
            throw new Error("JSON in message.content is missing 'thought' or 'tool_calls' array.");
          }
        } catch (e: any) {
          throw new Error(`Invalid JSON in message.content: ${e.message}. Content: ${message.content}`);
        }
      } else if (typeof message.content === 'string') {
        throw new Error(`Expected JSON with 'thought' and 'tool_calls', but received plain string content: ${message.content}`);
      }
    }

    throw new Error(`Invalid LLM response structure. Raw Data: ${JSON.stringify(rawData)}`);
  }

  override async postAsync(shared: any, prepRes: any, execRes: any) {
    shared.agentOutput = execRes;
    return execRes;
  }
}

class QflowAgent {
  private agentFlow: AsyncFlow;
  private agentNode: CustomAgentNode;
  private llm: AgentDeepSeekLLMNode;
  private tools: Record<string, Node | AsyncNode>;
  private messageSender: (message: AgentMessage) => void; // New: Function to send messages to frontend
  private userInputResolvers: Map<string, (value: string) => void> = new Map(); // To store resolvers for user input

  constructor(messageSender: (message: AgentMessage) => void) {
    this.messageSender = messageSender;

    // Override onAgentMessage to use the provided messageSender
    this.onAgentMessage = (message) => {
      this.messageSender(message);
    };

    const deepseekApiKey = process.env.DEEPSEEK_API_KEY;
    if (!deepseekApiKey) {
      this.onAgentMessage({ type: 'agent', content: 'WARNING: DEEPSEEK_API_KEY is not set. Agent LLM functionality will be limited or fail.' });
    }

    this.llm = new AgentDeepSeekLLMNode(this.onAgentMessage);
    this.llm.setParams({ apiKey: deepseekApiKey || '' });

    // Custom UserInputNode that interacts with the frontend via messageSender
    const customUserInputNode = new UserInputNode();
    customUserInputNode.execAsync = async (prepRes, shared) => {
      const prompt = customUserInputNode.params.prompt;
      const requestId = `user-input-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

      return new Promise((resolve) => {
        this.userInputResolvers.set(requestId, resolve);
        this.messageSender({ type: 'user_input_request', content: prompt, requestId: requestId });
      });
    };

    this.tools = {
      shell_command: new ShellCommandNode(),
      read_file: new ReadFileNode(),
      write_file: new WriteFileNode(),
      list_directory: new ListDirectoryNode(),
      user_input: customUserInputNode, // Use the custom UserInputNode
      system_notification: new SystemNotificationNode(),
      semantic_memory_node: new SemanticMemoryNode(),
    };

    this.agentNode = new CustomAgentNode(this.onAgentMessage, this.llm, this.tools);

    this.agentFlow = new AsyncFlow(this.agentNode);
  }

  // Method to resolve user input from frontend
  resolveUserInput(requestId: string, value: string) {
    const resolve = this.userInputResolvers.get(requestId);
    if (resolve) {
      resolve(value);
      this.userInputResolvers.delete(requestId);
    } else {
      console.warn(`No resolver found for user input request ID: ${requestId}`);
    }
  }

  async run(goal: string) {
    const sharedState = {};
    this.agentNode.setParams({ goal: goal });
    try {
      await this.agentFlow.runAsync(sharedState);
    } catch (error: any) {
      this.onAgentMessage({ type: 'agent', content: `Error during AsyncFlow execution: ${error.message}` });
      console.error('Error during AsyncFlow execution:', error);
    }
  }
}

export default QflowAgent;
