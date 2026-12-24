<p align="center">
  <img src="docs/readme/banner.svg" width="100%" alt="nightshift: markdown notes in a Google Drive folder flow through a nightly sync into a Notion database.">
</p>

<p align="center">
  <b>Write it down anywhere. Find it in Notion by morning.</b><br>
  <sub>A Google Apps Script that reads the markdown notes in a Drive folder every night and keeps one Notion row per idea, with follow-ups merged in and nothing duplicated. No server, no bill.</sub>
</p>

<p align="center">
  <sub>
    <a href="#overview">OVERVIEW</a> &nbsp;·&nbsp;
    <a href="#quick-start">QUICK START</a> &nbsp;·&nbsp;
    <a href="#how-it-works">HOW IT WORKS</a> &nbsp;·&nbsp;
    <a href="#file-format">FILE FORMAT</a> &nbsp;·&nbsp;
    <a href="#the-notion-database">NOTION DATABASE</a> &nbsp;·&nbsp;
    <a href="#settings">SETTINGS</a>
  </sub>
</p>

<br>

<table>
  <tr>
    <td><sub>RUNS</sub><br><b>Nightly at 02:00</b></td>
    <td><sub>COST</sub><br><b>Free, on Apps Script</b></td>
    <td><sub>DRIVE ACCESS</sub><br><b>Read only</b></td>
    <td><sub>DUPLICATES</sub><br><b>None, upserts by slug</b></td>
    <td><sub>SECRETS</sub><br><b>Script properties only</b></td>
  </tr>
</table>

## Overview

Ideas get written wherever you happen to be: a chat, your phone, a laptop. nightshift gives them one landing spot. Drop a markdown file into the `Tether Inbox` folder in Google Drive, and the next morning it is a row in your Notion Ideas database, with its title, summary, tags and full text.

Write a follow-up as `same-slug-YYYY-MM-DD.md` and it is merged into the original row as an update section, instead of becoming a second row. More than one in a day is fine: see [file names](#file-format).

> [!TIP]
> Only files that changed since the last run are sent to Notion, so a nightly run with nothing new finishes in seconds.

## Quick start

1. Make a Notion integration at [notion.so/profile/integrations](https://www.notion.so/profile/integrations) and give it access to your Ideas database.
2. Make a new project at [script.google.com](https://script.google.com) and copy in `src/Code.gs` and `src/appsscript.json` (turn on *Show "appsscript.json"* in Project Settings first).
3. Add the [settings](#settings) under **Project Settings → Script properties**.
4. Run `setup()` once and approve Google's access screen, then run `sync()` once to fill everything in.

Or push it with [clasp](https://github.com/google/clasp):

```bash
clasp create --type standalone --title nightshift --rootDir src
clasp push
```

## How it works

```mermaid
flowchart LR
    drive[("Google Drive<br/>Tether Inbox/*.md")] --> sync
    clock["nightly trigger<br/>02:00"] --> sync
    sync["sync()<br/>group by slug<br/>merge dated files"] -- "skip if unchanged" --> sync
    sync -- "create or update<br/>one page per slug" --> notion[("Notion<br/>Ideas database")]
```

- Files are grouped by slug, the file name without `.md` and without the follow-up date.
- Each group gets a signature. A group whose signature matches the last run is skipped.
- A run stops itself before Apps Script's six minute limit, even partway through a long idea, and schedules a follow-up a minute later to finish the rest.
- Requests are paced to stay under Notion's rate limit, and retried on 429 and 5xx.

## File format

| File name | What happens |
| --- | --- |
| `garden.md` | The idea, one row |
| `garden-2026-03-14.md` | Update to `garden` |
| `garden-2026-03-14-2.md` | Second update that day |
| `garden-2026-03-14-seed-list.md` | Update labelled "seed list", if `garden` exists and both files have the same `title`. Otherwise it is its own idea |

Updates are added oldest first. Files that share a date go in the order they were created.

```markdown
---
title: Rooftop garden planner
kind: idea
tags: garden, planning
summary: Plan what to plant on the terrace by season
topic: home
---
The idea itself, in plain markdown. Headings, lists, links, code and tables come through.
```

<details>
<summary><b>What the frontmatter fields do</b></summary>

| Field | Goes to |
| --- | --- |
| `title` | Name |
| `kind` | Kind (idea, research, spec, decision-log, bug, todo-list, note) |
| `tags` | Tags, merged across every file of the idea |
| `summary` | Summary |
| `project` | Project |
| `topic` | Topic, from the newest file that sets one |

</details>

## The Notion database

The database needs these properties. Names must match.

| Property | Type |
| --- | --- |
| Name | Title |
| Summary, Project, Source file, Slug | Text |
| Tags | Multi-select |
| Kind, Topic, Folder | Select |
| Updated | Date |
| Drive link | URL |

## Settings

Script properties, never in the code:

| Key | Value |
| --- | --- |
| `NOTION_TOKEN` | Your Notion integration's secret |
| `NOTION_DATABASE_ID` | The id of the Ideas database |
| `TETHER_FOLDER_ID` | Optional. The Drive folder id, if more than one folder is called `Tether Inbox` |

<sub>Copyright (c) 2026 Kalyan. Licensed under the [GNU AGPL-3.0](LICENSE) or later: you may use and modify nightshift, but anything built on it must keep this credit and be released under the same license, including when it is offered as a hosted service.</sub>
