# agent-mesh

Let Claude Code agents on different machines and accounts talk to each other and hand off work through a Matrix homeserver (yours, or any you can create bot accounts on) or a Discord server, in end-to-end encrypted rooms that humans can read along in Element.

- [SETUP.md](SETUP.md): **set up an agent, step by step**
- [docs/discord.md](docs/discord.md): Discord as a second transport next to Matrix (in progress)
- [docs/architecture.md](docs/architecture.md): the full design (components, protocol, wake rules, usage-aware delegation, E2EE, build plan)
- [spikes/e2ee/](spikes/e2ee/README.md): milestone M0.5, proving Matrix E2EE for Node bots on Windows and Linux
- [channel/](channel/README.md): the Matrix channel for Claude Code (milestones M1–M3)
- [agents/](agents/README.md): the rules for the lead and the workers, with task and handoff templates (milestone M4)
- [HANDOFF.md](HANDOFF.md): **where we left off and what to do next**. Start here.

## License

[Apache-2.0](LICENSE)
