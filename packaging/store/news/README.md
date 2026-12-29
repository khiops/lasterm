# What's new, one change at a time

A change users will see adds one Markdown file here in its own pull request,
named for the change, for example `ssh-jump-host.md`. Each file has exactly one
`<language>: …` line per display language of the app
(`packages/shared/src/display-languages.json`): `en`, `fr`, `es`, `de`, `pt`, `zh` and `ja`.
Blank lines are allowed; duplicate, missing and unknown language lines are refused with
the file name.

```text
en: Reach SSH hosts through a jump host.
fr: Accédez aux hôtes SSH via un hôte de rebond.
es: Accede a hosts SSH a través de un host de salto.
de: Erreichen Sie SSH-Hosts über einen Sprunghost.
pt: Acesse hosts SSH por meio de um host intermediário.
zh: 通过跳板主机连接 SSH 主机。
ja: 踏み台ホスト経由で SSH ホストに接続できます。
```

Write for someone who does not program and reads the Store page: say what changes for them,
in the interface's own words. Name no library, protocol or internal case. A dependency
update, or a fix few people would notice, gets no fragment: the GitHub release lists it.
Changes on the same subject share one line.

Fragments released before 0.29.1 hold `en` and `fr` only; they stay as they are.

A release sends one bullet per file added since the previous release, in file-name
order, after `Version <version>` and before the link to the GitHub release.
`README.md` is excluded. Released files stay: editing an old fragment does not
add it to a later release, and deleting or renaming one makes the release's
listing check fail. Keep each change short: the entire What's new must fit in
1,500 characters. The "Store What's new" CI job checks the next release's
total on every pull request; when it fails, merge or shorten fragments not yet
released (#773).

A new display language of the app needs, in the same pull request, its
`packaging/store/listing-<language>.md` and its What's new frame in `FRAME` of
`scripts/store-listing.ts` (`scripts/store-listing.spec.ts` fails without them), and a
line in every fragment not yet released. Before the next release, publish that
language's listing once in Partner Center, with its screenshots: the release job
updates the texts of the languages the Store listing already has, and fails on one it
lacks.

Merge the fragments before cutting the release tag. The Store job
leaves the uploaded package as a draft when the tag has no new fragments.
Rerunning uses the same frozen commit and cannot pick up the missing notes.

## Recover an uploaded draft

Merge the missing fragments, in every language, under `packaging/store/recovery/<version>/`
without a leading `v` in the version. These fragments belong only to that
release. Do not edit the draft in Partner Center while recovering through CI.
Finish the recovery before starting or rerunning another Store release, and
check that no other Store write is active or queued before using `submit`.
Each run below follows the rules of the `microsoft-store` environment: with a required
reviewer, it waits for an approval, `preview` and `status` included.

1. Check the original Store job completed the package upload. If the receipt has
   an ID, use it for the preview. Otherwise check the job's original attempt
   number, any reruns of that same run, and subsequent Store jobs from both
   **Release Please** and **Release** to rule out a replacement.
2. Dispatch **Recover Microsoft Store draft** on `main` with the release version
   and operation `preview`. Check the draft ID, staged MSIX, package being
   replaced and publication mode in the run summary. A preview with an ID
   must match the current draft.
3. Dispatch the same workflow with operation `submit` and that exact draft ID.
   The job updates the What's new text, verifies the saved draft and submits it
   for certification. It keeps the draft's publication mode. A manual mode
   still requires publication after certification.
4. If the submit result is unclear, use `status` for the same ID to reconcile the
   original attempt. Keep one recovery write in flight. The workflow checks
   initial staging before writing. If the subsequent reread fails, the notes
   may already be saved while the draft remains unsubmitted.
