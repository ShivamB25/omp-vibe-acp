# Use Mistral Vibe in OMP

`omp-vibe-acp` adds `mistral-vibe/vibe` to OMP's model picker. The model uses the active model in your local Mistral Vibe configuration.

1. Install [Mistral Vibe](https://docs.mistral.ai/vibe/code/cli). Run `vibe-acp --setup` and sign in with your Mistral plan. Disable pay-as-you-go if you want to use this provider.
2. From this checkout, run `bun install` and `omp plugin install "$PWD"`.
3. Restart OMP, open `/model`, and select `mistral-vibe/vibe`. To use it for workers, assign the `smol` and `task` roles to it. To use it for normal sessions and planning, assign `default` and `plan`.

Set `VIBE_ACP_PATH` to an absolute path if `vibe-acp` is not on `PATH`. OMP discovers the model without `/login`. Vibe owns authentication and sends the inference requests. The plugin checks for available Vibe allowance and refuses to send a prompt if pay-as-you-go is enabled. See [Mistral subscription billing](https://docs.mistral.ai/admin/billing-usage/subscriptions).

Verified with OMP 19.5.1 and Vibe 3.2.3 on Linux. This provider accepts text. Vibe runs in `ask` mode. OMP prompts for Vibe tool permissions in interactive sessions and denies them when no approver is available. OMP tools, including `/vibe` worker tools, are requested as text and executed by OMP.
