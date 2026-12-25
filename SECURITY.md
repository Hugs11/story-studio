# Security

## Scope

Story Studio is a local desktop application for Windows, Linux and macOS. It
has no network backend, no user accounts and no telemetry. All data stays on
the user's machine.

## Permissions model

Story Studio uses broad filesystem read access because it is a file editor: users select media files from arbitrary disk locations. This is intentional and documented.

Project files (`.mbah`) are written through the Tauri filesystem plugin to the
path explicitly chosen by the user. Generated or imported media writes are
routed to managed workspace folders (`fichiers-importes/`, `enregistrements/`,
`voix-generees/`, `images-generees/`, `zips-extraits/`) by the frontend or by
Rust commands depending on the workflow.

Write access is broad too. The frontend holds the Tauri filesystem plugin's
write commands (write, copy, create directory, rename, remove) over the same
scope as reads: every path except the system locations denied per platform in
`src-tauri/capabilities/`. The app uses them for its own files: project saves,
backups, recovery snapshots, edited images. This is a deliberate trade-off of a
local file editor, not a sandbox: guarantees enforced in Rust only cover
operations that go through a Rust command.

User-facing destructive operations, such as deleting media from disk, are
routed through Rust Tauri commands. Media deletion is constrained to files
inside the configured workspace, and only under:

- `fichiers-importes/`
- `enregistrements/`
- `voix-generees/`
- `images-generees/`

External source files, temporary files, directories, files next to a `.mbah`,
and `zips-extraits/` are not deleted by the media deletion flows. They can be
removed from the project/library, but the original disk file is preserved.

The Tauri capability configuration lives in `src-tauri/capabilities/`.

## Network

No external server is contacted without a user action or an explicit opt-in.

- The optional XTTS and ComfyUI integrations only accept `localhost`, loopback
  and private local-network addresses (so a server on another machine of the
  local network works); public URLs are refused.
- Podcast and RSS import fetch the URL the user enters (http/https only, size
  and time bounded, no host filtering).
- Searching by name sends the search term and the country derived from the interface language to the Apple Podcasts directory.
- YouTube import fetches the link the user enters with yt-dlp, downloaded on
  first use (see next item).
- Piper voice downloads and yt-dlp/Deno provisioning only reach a fixed list of
  official HTTPS hosts (GitHub, Hugging Face) and verify SHA-256 checksums.
- The official Lunii metadata lookup and the new-release check run only after
  the user enables them in Preferences.

## Bundled binaries

Native FFmpeg and 7-Zip executables are bundled for every supported platform.
They are invoked as subprocesses with arguments constructed in Rust. User
input is never interpolated into a shell command; executable paths and
arguments are passed as discrete process parameters.

See `THIRD_PARTY_NOTICES.md` for provenance details on the bundled binaries.

## User-configured external launchers

If the user enables the **ComfyUI** integration and supplies a path to a local
launcher (Preferences → ComfyUI), Story Studio can start that file to launch
the ComfyUI server. Windows `.bat` and `.cmd` files are passed to `cmd /c` as a
discrete argument; Unix `.sh` files are either executed directly or passed to
`/bin/sh` as a discrete argument. Other executable launchers run directly.
The launcher must be a regular local file and cannot be a symbolic link. Its
path comes from local preferences only and is never fetched remotely. Story
Studio does not download, install or auto-update ComfyUI.

If no ComfyUI launcher is configured, this integration spawns no external
process.

## Reporting a vulnerability

If you find a security issue, please **do not open a public GitHub issue**.
Instead, use **GitHub Private Vulnerability Reporting** on this repository:

> Security tab → "Report a vulnerability"

Please include a description of the issue, steps to reproduce, and the Story
Studio version. You will receive a response within 7 days.
