# Toolspell docs

## Using Toolspell

- [Run Toolspell](./user/install.md)
- [Pairing and access](./user/pairing-and-access.md)
- [Troubleshooting](./user/troubleshooting.md)

---

## Working on Toolspell

Start with the [development runbook](./operations/development.md) and [AGENTS.md](../AGENTS.md).
To see what a server or the desktop app did, read its [logs and trace file](./operations/observability.md).
Outside contributions follow [CONTRIBUTING.md](../CONTRIBUTING.md).

Internal notes preserve architectural decisions, constraints, and implementation traps that the
source alone does not explain. Most code changes do not need an internal documentation update.
Follow the [documentation rules](../AGENTS.md#documentation) before adding one.

- [Architecture overview](./internals/overview.md)
- [Glossary](./internals/glossary.md)
- [Effect services](./internals/effect-services.md)
- [Environment auth](./internals/environment-auth.md)
- [Configuration](./internals/configuration.md)
- [Connection runtime](./internals/connection-runtime.md)
- [Runners](./internals/runners.md)
- [Web UI](./internals/web-ui.md)
- [Testing](./internals/testing.md)
- [Naming](./internals/naming.md)
- [Agent context](./internals/agent-context.md)
- [Security model](../SECURITY.md)
