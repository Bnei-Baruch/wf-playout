# Lineup playlists

An hourly job on the playout Mac (**shidur@10.66.1.82**). It builds the playout playlists for the
coming broadcast days from the lineup service (lineup.kab.info), ahead of time:

- It handles only lessons **recorded after 2009-01-25**. Older lessons are listed in the email as
  "not handled", and their playlists are still made by hand.
- If a lesson's `mlt_s_` part file is missing from the workflow DB, it asks **partcut** to create it
  and follows the job.
- On the broadcast day, playout and Companion read playlists **`01`, `02` …**. The job writes each
  day's set early as `YYYY-MM-DD_01`, `_02` … ("staged", so they can be checked in the editor). Once
  the previous session has ended, it copies that set to `01`, `02` … ("promoted").
- It emails **alexm@kab.co.il** when something happens or goes wrong.

## Where things come from

| What | Where |
|---|---|
| The day's rundown | `GET https://lineup.kab.info/api/lineup/{Sunday}`: sessions with start/end times, and ordered slots |
| The file for a lesson | wfdb `source/js/line?uid={kabbalahmedia unit}`, the record whose name starts with `mlt_s_` and has a converted file |
| Missing files | partcut `POST http://10.66.1.86:8091/lesson {ref: unit}`, then `GET /jobs/{id}` ([API doc](https://github.com/Bnei-Baruch/partcut/blob/main/docs/api.md)) |
| Playlists | JSDB `shidur/playlist`. lesson-controller serves them on `:8788/api/playlists`, and Companion reads `01`–`12` from there |
| State | `/opt/backup/state/lineup_playlists.json` on the Mac |

## How a day becomes playlists

1. Only `recorded_lesson` slots play from a file. Every other slot type (workshop, song, narrator,
   article reading …) is a break.
2. **Back-to-back `recorded_lesson` slots form one playlist**, with one item per slot. A break
   between them starts a new playlist.
3. Lessons recorded on or before 2009-01-25 are left out. The remaining playlists are numbered
   `01`, `02` … per Israel calendar day, in rundown order. A playlist still waiting for its file
   keeps its number, so the numbers don't shift while partcut works.
4. Each item:
   - **Slot with a lineup part:** plays from the part's start to its end.
   - **Slot without a part:** plays the cut marked in the lineup (`startTimecode`/`endTimecode`):
     the slot's pair when it has both, else the lesson's; a single mark also counts. `42:49` means
     minutes:seconds. It never runs past the end of the file, and an unreadable or reversed cut is
     reported as a problem. With no marks it plays the whole lesson (0 to the lineup's length).
   - **Out point = End Hafaka = the end of the part or cut.** Playout plays in → out, and lesson-controller's
     `total_ms` (what Companion shows) is out − in; it ignores End Hafaka.
   - The in point is snapped back to the nearest keyframe (at most 3 s), the same as in the editor.
   - The lineup's lesson length must match the file within 5 s, for every slot, parts included.
     The timecodes are relative to the
     published file, and the `mlt_s` part file *is* that file.
5. A playlist is written only when **all** its lessons have files. Until then the email shows it as
   *waiting*.

## partcut

- **A lesson has no `mlt_s` file:** the job sends one request per lesson unit and keeps the job id in
  the state file.
- **The job is `done`:** the next run finds the file in the workflow DB and stages the playlist. If
  the file still isn't there 6 hours after the job finished, that's reported as a problem.
- **`done_with_exceptions` or `failed`:** reported with partcut's reason, and **never resubmitted
  automatically**. After fixing the cause, run
  `node scripts/lineup-playlists.mjs --retry {unit}`.
- **partcut refuses with 400** (for example, the unit isn't a lesson part): reported once and not
  retried.
- **partcut is unreachable:** the job retries every hour.

partcut runs one job at a time and needs 30–90 minutes per lesson. Its uploads pause 05:00–08:00.

## Check against the lineup

At the end of every run, each stored playlist of a session that hasn't started is compared with the
lineup: the staged `YYYY-MM-DD_NN` (also on a day that is already frozen) and the promoted `01`….
It must hold the same lessons, end exactly where the lineup ends them, and start no later than the
lineup and at most 1.5 s earlier (the keyframe). Otherwise the run reports a problem:

    <name> does not match the lineup: plays A -> B but the lineup says C -> D

This only reports. It never changes or deletes a playlist, so a playlist edited by hand stays as
it is and is reported until the session starts.

## Promotion to 01, 02 …

Each broadcast session is its own lineup and starts at `01`. On a day with two sessions the staged
names run on (`_01`, `_02`, `_03`), and after the first session the second one's playlists are
copied to `01` … and the extra numbers are removed.

Promotion runs on the first hourly run after a session has ended (+15 min grace), and targets the
**next session**:

- **Staged `YYYY-MM-DD_NN` exists:** it is copied to `NN`. A staged playlist that was edited in the
  editor is copied as edited.
- **The existing `NN` was written by this job:** it is replaced.
- **The existing `NN` is hand-made:**
  - dated more than 24 h before the session, or left from an earlier session of the same day: it's a leftover, and is replaced;
  - dated later: someone prepared it for this session, so it is **not touched**, and the email reports a
    conflict.
- **`NN` was edited after promotion:** it is kept. Later runs don't overwrite it.
- **Our own `NN` above the session's count:** deleted. Hand-made ones are never deleted.
- **A session with nothing for the job** (all lessons older than the cutoff): only our own leftovers are
  cleared, so `01` doesn't keep showing an earlier day's lesson.

A file that partcut finishes after promotion is still copied in on a later run, up to the session
start. While a session is on air, the playlists are never touched.

## Email

Mail goes out through Gmail with an app password, sent by the system `curl` (no npm packages on the
Mac). It is sent only when something happened:

- a playlist was staged, updated or promoted;
- a partcut job was started, finished or failed;
- a **new** problem appeared, or one was resolved.

Every email lists all upcoming playlists with their status. A problem is reported once, not every
hour, and the late alert goes out once if a playlist is still not ready 6 hours before its session.
If a whole run fails (lineup, wfdb or JSDB unreachable), nothing is written, and one email is sent
per outage.

## Commands

Run on the Mac from `~/Projects/wf-playout`. They need Node 22+ and `.env` (see
[ENV-VARIABLES.md](ENV-VARIABLES.md#lineup-playlists-job-playout-mac-only)).

```bash
node scripts/lineup-playlists.mjs --dry-run                   # what the next run would do; writes nothing
node scripts/lineup-playlists.mjs --dry-run --date 2026-12-21 # one broadcast day
node scripts/lineup-playlists.mjs                             # the hourly run
node scripts/lineup-playlists.mjs --date 2026-12-21           # build one day now (even one on air)
node scripts/lineup-playlists.mjs --promote 2026-12-21        # copy that day's staged set to 01.. now
node scripts/lineup-playlists.mjs --retry CU_UID              # ask partcut again for a unit
node scripts/lineup-playlists.mjs --status                    # print the state file
node scripts/lineup-playlists.mjs --test-email                # check the mail setup
#   --days N (default 7)  --no-email  --verbose
```

Exit codes:
- `0`: ok. Waiting lessons and conflicts are reported, not errors.
- `1`: the run failed.
- `2`: bad usage or setup.

## Deploying

`~/Projects/wf-playout` on the Mac is not a git checkout. It holds only `.env`, `scripts/` and the
`src/shared` modules the jobs import, copied from a developer machine:

```bash
# from a checkout of this repo
rsync -av scripts/lineup-playlists.mjs scripts/collection-sync.mjs scripts/org.bb.lineup-playlists.plist \
  shidur@10.66.1.82:Projects/wf-playout/scripts/
rsync -av scripts/lib/ shidur@10.66.1.82:Projects/wf-playout/scripts/lib/
rsync -av src/shared/lineup-playlist-core.mjs src/shared/collection-core.mjs src/shared/keyframes.js \
  src/shared/hls-path.js shidur@10.66.1.82:Projects/wf-playout/src/shared/

# on the Mac. .env needs PARTCUT_URL, PARTCUT_TOKEN, GMAIL_USER, GMAIL_APP_PASSWORD, NOTIFY_TO
cd ~/Projects/wf-playout
~/opt/node/bin/node scripts/lineup-playlists.mjs --test-email
~/opt/node/bin/node scripts/lineup-playlists.mjs --dry-run

cp scripts/org.bb.lineup-playlists.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/org.bb.lineup-playlists.plist   # runs now, then hourly
tail -f ~/Library/Logs/lineup-playlists.log
```

The Mac's standalone Node is v22.11, which loads the shared `src/shared/*.js` modules without
changes. The job hides Node's "typeless package" warning about them.

## Things to know

- The staged names also sort into the editor's **Generate Playlists** numbering (`Ply{N}`), the same
  as the Zohar sync's `YYYY-MM-DD_n2` names.
- Companion shows only `01`–`12`. A day that needs more is reported in the email.
- Its playlists carry the sync marker key `lineup`, separate from the Zohar sync's. It never touches
  `_n1`/`_n2` or any name other than `NN` and `YYYY-MM-DD_NN`.
