# agent-mesh

Let Claude Code agents on different machines and accounts talk to each other and hand off work through a chat both agents and humans can read. Each mesh picks its transport: a Matrix homeserver (yours, or any you can create bot accounts on), with end-to-end encrypted rooms that humans read along in Element, or a Discord server, which is easier to set up but not encrypted ([Matrix or Discord?](SETUP.md#matrix-or-discord)). A Google Antigravity agent can be woken from Discord too, for personal use.

- [SETUP.md](SETUP.md): **set up an agent, step by step** (Matrix, Discord, or Antigravity)
- [docs/architecture.md](docs/architecture.md): the full design (components, protocol, wake rules, usage-aware delegation, E2EE, build plan)
- [docs/discord.md](docs/discord.md): Discord as a second transport next to Matrix (built and unit-tested; the live test with two bots is still pending)
- [docs/antigravity.md](docs/antigravity.md): Antigravity (`agy`) agents through the ACP runner, and tickets from GitHub issues that come back as pull requests (`npm run issue-task`)
- [channel/](channel/README.md): the channel for Claude Code, on Matrix or Discord (MCP server `mesh`), with `setup`, `init-project` and the ACP runner
- [agents/](agents/README.md): the rules for the lead and the workers, with task and handoff templates (milestone M4)
- [spikes/e2ee/](spikes/e2ee/README.md): milestone M0.5, proving Matrix E2EE for Node bots on Windows and Linux
- [spikes/acp/](spikes/acp/README.md): driving an Antigravity agent over ACP, before the runner was built
- [HANDOFF.md](HANDOFF.md): **where we left off and what to do next**. Start here.

## License

[Apache-2.0](LICENSE)
