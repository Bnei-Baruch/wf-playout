# Collection sync

Keeps one saved playlist per recorded-lesson slot (for example the evening Zohar lesson,
17:30–18:30, Sunday to Thursday) in `shidur/playlist`. Each playlist holds one lesson from a
kabbalahmedia collection (for example Zohar LaAm, `l3SN6LvG`).

The schedule changes from day to day, so a job on the playout Mac (**shidur@10.66.1.82**) re-syncs
**twice a day** (06:00 and 15:00 Israel time).

| What | Where |
|---|---|
| Playlists | JSDB `https://shidur.kab.info/db/shidur/playlist`. **lesson-controller** (Daily-rerun-playout, same Mac) polls it every 30 s and mirrors it to `/opt/backup/state/playlist_feed.json`. |
| Schedules | `/opt/backup/state/collection_schedule.json` on the Mac. JSDB accepts writes outside `shidur/playlist` but does not keep them. |
| Editor panel | **Collection ▸** in the editor: Preview, **Sync once**, and a copyable command that saves the schedule on the Mac. The HTTPS page cannot reach the Mac, so it cannot edit the schedule file itself. |

## Where the lessons come from

| Source | Used for |
|---|---|
| `study.kli.one/api/events` + `/events/{id}/parts` | **Authoritative.** Names the exact unit for each slot (`lesson_link …/cu/{unit}?c={collection}`), but only about 1–2 days ahead. The study team skips lessons, so their assignment always wins. |
| `events.kli.one/api/events` | The calendar, years ahead. Slot dates after the study horizon get a **projected** lesson: the next one in collection order. |
| `kabbalahmedia.info/backend/collections/{id}` | The collection's ordered units (`name_in_collection`). |
| `wf.kab.info/wfdb` | The playable file. Archive records have `line.uid` = unit id; the fallback is file name `mlt_s_` + the stem of the kmedia `heb_o_*.mp4`. |

## What a sync does

1. Moves slots that have already started into the schedule's `aired` history. They are never
   touched again.
2. Works out which lesson goes on which date:
   - dates the study service has assigned use its lesson;
   - later calendar dates continue in collection order from the last assigned lesson;
   - before the study service has assigned anything, the order starts from the operator's
     **start lesson #**.
   - a date the study service gives several lessons (`lesson_link` plus `custom_links` into the
     collection, e.g. "שיעור שני") gets one playlist with one part per lesson, in collection order;
   - on projected dates a **short lesson** (under `shortLessonMin`, default 25 min) shares a
     playlist with a neighbour **from the same parasha** (taken from the unit's Hebrew name,
     `פרשת …`): part 2 after the lesson before it, or, if it would open a date, with the next
     lesson as part 2. At most two parts per playlist. With no same-parasha neighbour it airs on
     its own date.
3. Finds each lesson in the workflow DB.
   - A lesson that isn't there yet is reported as **missing** and retried on the next run.
   - Later lessons are not shifted, so the order still matches the study service.
4. Writes playlists named `YYYY-MM-DD_{prefix}`. Each playlist:
   - holds one item covering the whole file;
   - has `date` set to the slot start time;
   - has `autoplay` set per schedule (off by default);
   - carries a `sync: {key, fingerprint}` marker.
5. Updates or deletes its own playlists when the calendar or the study service changes.
6. **Cleans up:** deletes the playlists it wrote for dates that have passed. Only playlists still
   carrying this schedule's `sync` marker are deleted; hand-made or hand-edited playlists are
   kept. Today's playlist stays until the next day's first run.

**Manual edits are protected.** Saving a playlist in the editor drops the `sync` marker, so
the sync treats it as edited and never changes or deletes it:

- If the sync would put the same lesson there anyway, the playlist is reported as **kept**.
- If the sync now wants a different lesson, it is reported as a **conflict**. To resolve one,
  delete or rename that playlist and the next sync recreates it.
- A playlist with the same name that the sync never wrote is also a conflict, and is never
  overwritten.

If any source API fails, the run aborts before writing anything.

## Stored state

`/opt/backup/state/collection_schedule.json` maps each schedule key
(`{collectionId}-{studyType}`) to its record. Set `COLLECTION_SCHEDULE_FILE` to use another path.
A record holds:

- the schedule definition;
- `aired` (history);
- `planned` (each upcoming slot and the fingerprint of the playlist written for it);
- `lastSync` (counts, conflicts, missing lessons, warnings and any error).

The file is written atomically (write to `.tmp`, then rename). A corrupt file stops the run
instead of being overwritten.

A **Sync once** from the editor keeps no record. Its playlists still carry the schedule's
`sync` marker, so the Mac job adopts them as its own on its next run, as long as the prefix
matches.

## Commands

Requires Node 18+. There are no npm dependencies, and `.env` is read directly. Run them on the
Mac from `~/Projects/wf-playout`.

```bash
# Create or update a schedule, then sync it now
node scripts/collection-sync.mjs --save --collection l3SN6LvG --start 314 --prefix n2 --days 4
#   optional: --type zohar_lesson  --title "Zohar Lesson"  --from YYYY-MM-DD  --short-min 25
#             --autoplay / --no-autoplay

node scripts/collection-sync.mjs --list                 # saved schedules and their last sync
node scripts/collection-sync.mjs --delete l3SN6LvG-zohar_lesson   # stop syncing (playlists stay)

node scripts/collection-sync.mjs                        # sync every schedule (what launchd runs)
node scripts/collection-sync.mjs --dry-run [--key KEY]  # print what would change, write nothing

# Preview without saving (always a dry run)
node scripts/collection-sync.mjs --collection l3SN6LvG --start 314 --days 4
```

`--start` cannot change once lessons have aired, because the order then continues from history.

Exit codes:
- `0`: ok. Conflicts and missing lessons are reported, not errors.
- `1`: a schedule failed.
- `2`: bad usage, an unreadable schedule file, or `.env` missing `REACT_APP_JSDB_STATE` or
  `REACT_APP_JSRP_BACKEND`.

## Deploying the twice-a-day job

The job runs on **shidur@10.66.1.82** (macOS, Apple silicon, system timezone Asia/Jerusalem).
The editor itself is static files on the playout nginx, so it can't run on a schedule.

```bash
# once: Node (the host has Homebrew at /opt/homebrew but no Node yet)
/opt/homebrew/bin/brew install node

# code: only scripts/, src/shared/collection-core.mjs and .env are needed
git clone https://github.com/Bnei-Baruch/wf-playout ~/Projects/wf-playout
cp /path/to/.env ~/Projects/wf-playout/.env
cd ~/Projects/wf-playout
node scripts/collection-sync.mjs --save --collection l3SN6LvG --start 314 --prefix n2 --days 4

# schedule (06:00 and 15:00 local)
cp scripts/org.bb.collection-sync.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/org.bb.collection-sync.plist
launchctl start org.bb.collection-sync          # run once now
tail -f ~/Library/Logs/collection-sync.log
```

To update: `git pull` in `~/Projects/wf-playout`. launchd picks up the new code on the next
run.
