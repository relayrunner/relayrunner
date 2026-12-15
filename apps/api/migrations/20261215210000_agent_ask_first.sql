-- Whether the agents MCP server asks the person in the chat before each change this agent makes in
-- the workspace (apps/agents confirmFirst). On by default; a person turns it off for their own
-- agent in Settings → Agents when it runs where nobody can answer the question, such as a cloud
-- or background session.
ALTER TABLE `agent_grant_workspace` ADD `ask_first` integer DEFAULT true NOT NULL;
