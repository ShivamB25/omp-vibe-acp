# Use Mistral Vibe in OMP

`omp-vibe-acp` adds `mistral-vibe/vibe` to OMP's model picker. The model uses the active model in your local Mistral Vibe configuration.

1. Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli). Run `vibe-acp --setup` and sign in with your Mistral plan. Select a Vibe plan model and disable pay-as-you-go.
2. From this checkout, run `bun install` and `omp plugin install "$PWD"`.
3. Restart OMP, open `/model`, and select `mistral-vibe/vibe`. To use it for workers, assign the `smol` and `task` roles to it. To use it for normal sessions and planning, assign `default` and `plan`.

Set `VIBE_ACP_PATH` to an absolute path if `vibe-acp` is not on `PATH`. OMP discovers the model without `/login`. Vibe owns authentication and sends the inference requests. The plugin checks for available Vibe allowance and refuses to send a prompt if pay-as-you-go is enabled. See [Mistral subscription billing](https://docs.mistral.ai/admin/billing-usage/subscriptions).

## Inputs and tools

- Send text and image attachments. Images require a Vibe version that advertises image input over ACP and an active model that can read images. Vibe 3.2.3 processes text and images separately, so refer to multiple images by attachment order rather than by inline placement.
- Use OMP tools as usual, including `/vibe` worker tools. OMP advertises enabled tools in the prompt, parses the model's textual tool calls, and applies its own tool and approval rules.
- The plugin configures the child process to deny Vibe-native tools and disable its MCP servers, connectors, and subagents. It requests `ask` mode and rejects all Vibe-native permission requests. These settings do not sandbox `vibe-acp`, and Vibe's enforced admin settings still take precedence.

ACP is an agent protocol, not an OpenAI-compatible API. Tool selection depends on the active model following the prompt format. Vibe can report failed native tool attempts even when the plugin has set its deny list. [Vibe supports exposing client tools through MCP](https://github.com/mistralai/mistral-vibe/issues/1771#issuecomment-7558291509), but this plugin keeps MCP tool discovery and execution in OMP. It does not provide native OpenAI function calling or audio input.

Verified with OMP 19.5.1 and Vibe 3.2.3 on Linux.
