# Repo order

Where journeys and primary sources live in this repo. This file is the single order for `GLOSSARY.md`, `docs/adr/`, `.scratch/`, journey maps and tickets. `robots sync` overwrites this copy; edit the source, robots `order/repo-order.md`.

## Layout

```
/
├── raw/                        ← primary sources
│   └── <source>/local/         ← this machine only, git-ignored
├── .scratch/
│   ├── <journey>/              ← a living journey
│   │   ├── map.md
│   │   ├── spec.md
│   │   ├── design.md           ← the journey's design, when it has one
│   │   ├── .gitignore          ← only what this journey keeps local
│   │   ├── issues/
│   │   ├── notes/              ← observations made in this journey
│   │   ├── research/           ← delegated findings
│   │   ├── briefs/             ← work handed to an agent: the brief and what came back
│   │   └── <artifact>/         ← any other by-product
│   ├── inbox/<idea>.md        ← not a journey yet
│   ├── runs/<run>/            ← one-off experiments, worker jobs and disposable briefs; robots order skips it
│   └── dormant/<journey>/     ← put to sleep
└── docs/agents/
```

Nothing else sits in `.scratch/` or at a journey's top: a loose file has no place a reader would look.

## Map head lines

Right under the title, as `Key: value`, these four keys only. No dates: git records them.

- `Status: closed`: destination reached. Absent means living.
- `Superseded by: <where>`: where a closed journey's work continues.
- `Label: implement`: the stage. Absent means planning (the map collects decisions).
- `Root: <path to the root map.md>`: a branch stub; the map lives in another repo.

## Journey map and tickets

This section is the working rule for journey maps and tickets.

- A map collects decisions, not work. When nothing is left to decide, cut the work into sessions (session skill); the urge to just do it means you reached the map's edge.
- Under the head lines, five headings in this order: Destination, Notes, Decisions so far, Not yet specified, Out of scope. Write the destination before the first ticket. Notes never override this section.
- The map is a table of contents: one line of gist and a link per decision. The decision itself lives only in its ticket.
- A ticket is `issues/NN-<slug>.md` with a `Type:`, a `Status:` and a `Hand:` line, plus `Blocked by:` when another ticket blocks it. Type: `research` finds facts, `prototype` makes something to look at, `ask` is one question for Namu, answered one at a time, `task` does work only to unblock a decision. Triage labels (bug, enhancement) stay off journey tickets. Status: `open`, `resolved`, or `closed` (out of scope). Hand: `#aside`, `#moru` or `#namu`.
- A question you can state sharply now is a ticket; one you cannot goes under Not yet specified.
- Resolving, in the same turn: write `## Answer` in the ticket, set `Status: resolved`, add one line to Decisions so far, and fix every other ticket the decision changed (its hand, its question, or close it).
- A `Hand: #namu` ticket closes only on his own words. An agent does not fill his share, picking among drafts included.
- Out of scope: set `Status: closed` with one line why and list it under Out of scope. It does not come back.
- GLOSSARY: write a term when it is settled, saying only what it is (no paths, commands or implementation), and only words particular to this repository. Where it differs from Namu's wiki words, the wiki meaning wins; say the difference in one line. Words to avoid go on an `_Avoid_:` line under the term; an industry-standard term never goes there, because AGENTS.md keeps a word whose original is English in English (Namu 11/17, the post-gate and worker retirements). When a definition mentions another term from the same glossary, bold it (`**term**`) to show how they relate; keep non-term emphasis out of bold (use italics or plain text) and do not start a definition line with `**`.
- ADR: adding or removing a skill, provider, model or seat always gets one (ADR 0009). Otherwise write one only when the decision is hard to reverse, surprising without its context, and a real trade-off. When work would contradict an existing ADR, surface the conflict instead of quietly overriding it.

## Moves

- **An idea, not a journey yet**: `.scratch/inbox/<name>.md`, a date and a line or two. Promote it by moving it to `.scratch/<name>/map.md`.
- **A journey quiet for 14 days**: close it, or move it whole to `.scratch/dormant/`, contents untouched. The path is the verdict.
- **A tool born in a journey that starts running every day** (a launchd job or a skill calls it): move it to the repository that owns it. The journey keeps only `map.md`, closed, with `Superseded by: <new path>`.
- **Primary sources** (recordings, transcripts, mail, PDFs, reference texts): `raw/`, tracked, since several journeys read them. What stays on this machine goes under `raw/**/local/`, git-ignored.
- **A handoff**: the OS temporary directory. What must outlive the session goes into the journey first.
- **Work handed to an agent** (a brief, a handoff someone will read again, the report or log that came back): the journey's `briefs/`.
- **A one-off job, experiment or disposable brief**: `.scratch/runs/<run>/`; `robots order` skips it. Move it out into a journey if it becomes something living.

## Departments

A department folder inside a repository, such as `~/Projects/<workspace>/RND/`, names who owns the work, not where it is kept. Its journeys and inbox ideas go in the repository's root `.scratch/`, and the journey's `map.md` says which department it belongs to.

Done when `robots order <repository>` lists nothing for the journeys you touched.

## Changelog
A repository that is a harness or a tool someone feels (robots for the Mac wiring and Aside's skills, moru for Moru, and any seat's own repository) keeps one `CHANGELOG.md` at its root, in the shape of the Aside changelog (docs.aside.com/changelog):
- A release heading `vN.MMDD.K`: N is the harness generation, MMDD the day, K the batch of that day.
- Under it, short group titles named by what a person notices, then items tagged [새 기능], [개선] or [고침], each with one 왜 line and its commit hashes.
- A change adopted from an experiment (the night lab, a replay, a trial) carries that experiment in its 왜 line: what was compared and the counts before and after (for example 「9번 중 0번 → 3번 중 2번」).
- The hand that commits a change a person would notice adds its line in the same turn. Chores and internal refactors stay in the commit log only.
Why: a commit says what changed; the changelog says for whom and why, so a change can be picked and ported between harnesses (Aside, Moru, Pi), and Namu can read the rhythm.

## Comments

Write a comment only for a "why" the code cannot show (an external constraint, an approval record, or a non-obvious invariant), and keep it short. Do not write comments that restate the code, justify a workaround, or leave `TODO`, `FIXME`, `HACK`, or `XXX` notes; turn repeatable rules into a deterministic check or lint rule instead (hellowriter ADR 0034).
