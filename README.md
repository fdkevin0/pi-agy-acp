# pi-agy-acp

[![CI](https://github.com/fdkevin0/pi-agy-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/fdkevin0/pi-agy-acp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-agy-acp)](https://www.npmjs.com/package/pi-agy-acp)

> [!CAUTION]
> **This extension can get your Antigravity access suspended** (see
> [#76](https://github.com/fdkevin0/pi-agy-acp/issues/76)). The
> [Terms of Service](https://antigravity.google/terms) prohibit using `agy` as a
> "raw model proxy for an external agent loop," which is how this extension works.
> Suspensions can be [appealed](https://forms.gle/hGzM9MEUv2azZsrb9).

This extension uses Google Antigravity in Pi through the locally installed `agy`
CLI, with streaming text and reasoning, images, and parallel tool calls.

## Officially supported alternative

Pi is an [eligible app for Google AI Ultra plans](https://aistudio.google.com/docs/google-ai-plan-in-other-apps):
in Pi's model provider settings, select **Google AI Ultra plan** and connect your
personal Google Account. Without Ultra, use a
[Gemini API key](https://aistudio.google.com/apikey).

## Prerequisites

- Node.js >= 22.19.0.
- Pi (`@earendil-works/pi-coding-agent`) 1.5.x.
- The official `agy` CLI >= 1.5.23, signed in with your Google account.
  Run `agy` (or `agy acp --login` in headless/SSH terminals) to complete sign-in
  before using the extension.

## Install

Install from GitHub (recommended) or npm:

```sh
pi install git:github.com/fdkevin0/pi-agy-acp
# Or:
pi install npm:pi-agy-acp
```

Add `-l` to install only for the current project (`.pi/settings.json`). To try,
update, or remove the extension:

```sh
pi -e git:github.com/fdkevin0/pi-agy-acp
pi update --extensions
pi remove git:github.com/fdkevin0/pi-agy-acp
```

For npm, remove `npm:pi-agy-acp` instead. Add `-l` when removing a project-local
installation. See [development setup](docs/development.md) for local testing.

## Usage

Start `pi`, then use `/model` to select a model under `antigravity-acp` (or run
`/agy-acp refresh` to force a live catalog refresh). Available models and
reasoning levels are discovered dynamically from your Antigravity account and
cached locally in `catalog.json`.

| Command | Purpose |
| --- | --- |
| `/agy-acp` or `/agy-acp status` | Show runtime state, account details, models, sessions, and the last turn. |
| `/agy-acp quota [used\|remaining]` | Show account details, grouped quota bars, and reset countdowns (remembers the last selected mode). |
| `/agy-acp refresh` | Force a live model catalog refresh from `agy` without starting a conversation. |
| `/agy-acp reset` | Dispose the ACP runtime and clear sessions, quota cache, and warning history; the next request rebuilds from Pi's history. |

After an Antigravity turn settles, the status bar shows quota usage (for example,
`AGY 20%`, or `AGY 80%` in `remaining` mode) and warns when quota is low; see
[quota status](docs/reference.md#quota-status-and-warnings).

Default prices are zero, not a promise of free calls. Pi pricing overrides are
used when configured.

## More information

- [Reference](docs/reference.md): commands, quota UI, configuration, stored data, model discovery, and limits.
- [Development](docs/development.md): local setup, source layout, verification, and CI.
- [Architecture](docs/architecture.md): runtime, transport, security boundaries, and SQLite telemetry internals.
- [Changelog](CHANGELOG.md): release history and upcoming changes.
- [Attribution](NOTICE) and [MIT license](LICENSE).

For contributions, see [CONTRIBUTING.md](https://github.com/fdkevin0/pi-agy-acp/blob/main/CONTRIBUTING.md). Report vulnerabilities through the [security policy](https://github.com/fdkevin0/pi-agy-acp/blob/main/SECURITY.md).
