# Lineup routing

An hourly job on the playout Mac (**shidur@10.66.1.82**). It puts the files of the **old** recorded
lessons in the lineup (recorded on or before 2009-01-25, the ones
[lineup playlists](LINEUP-PLAYLISTS-README.md) lists as "not handled") into the PlayDeck routing
folder, ahead of their broadcast. Until now Natasha did this by hand.

- Lessons only. Clips are not handled, and the numbered clips in the routing folders are never touched.
- Only the first session of each day (the morning lesson, `SHIUR-BOKER`). Lessons in other sessions
  are listed in the email as not handled.
- It emails **NOTIFY_TO** when something happens or goes wrong.

## How a lesson gets there

1. **The file.** lineup lesson → its kabbalahmedia unit (`kmPageLink`) → in MDB, the **public**
   Hebrew file: `heb_o_….mp4`, never `_hd`, published, not removed and `secure` 0 (what
   kabbalahmedia.info shows). The lineup's `videoLink` file wins if it is public, else the newest
   (MDB keeps old versions `published` but `secure` 1, and a censored `_n1-1` next to the old
   `_n1`) → that file's **parent** (name and sha1). Without `MDB_TOKEN` the unit's files come from
   MDB's open `/rest/files/?query=<film date>` search.
2. **The backup.** The parent is looked up by name in all month folders of the backup share (they are named by backup date, not recording date)
   (`<backup>/<YYYY-MM>/<type>/<file>`) and accepted only if its sha1 matches. If the name is not
   there, every file of the same recording date (and size) is checked by sha1. sha1s are cached in
   the state file by path, size and mtime; a read that ends short or stalls for 2 minutes is reported and retried next hour, never cached.
3. **Conversion.** H.265 Main (`hvc1`), 1920×1080, 25p progressive, ~8 Mb/s, with AAC stereo
   48 kHz audio (192 kb/s), in an MP4. It must be **8-bit 4:2:0**: the playout video card cannot pass
   4:2:2 through. Interlaced sources are deinterlaced (detected from the frames with
   `idet`, because old files are often flagged progressive), other sizes scaled to fit without stretching (4:3 gets black bars on the sides). The file is written
   as a hidden `.…partial` and renamed into place after its duration is checked against the source.
4. **The name and folder.**
   `<routing>/SHIUR-BOKER/<n>_<weekday>/<PREFIX>_<parent name without heb_o_rav_>.mp4`, where
   `<n>` is the broadcast weekday (1 Sunday … 7 Saturday) and the weekday folder is whichever folder
   starts with `<n>_`.

   | Prefix | Lesson |
   |---|---|
   | `SIHOT` | the series "שיחות על הדרך" |
   | `PTICHA` | "פתיחה לחכמת הקבלה" (Companion reports it to the lineup as `TAS`) |
   | `RABASH` | the TES series Rabash himself teaches |
   | `TAS` | every other TES lesson |
   | `RAV` | everything else, including lessons on Rabash's articles and letters |

   The prefix is what the lesson lineup uses to get each lesson's start and end live, so it must be
   exact and in capitals. It is decided from the lineup title (`sourceRef`), the unit's MDB
   collections and the published file name (`bs-tes`). The email shows why each prefix was chosen.
5. **Last week's files.** Once every old lesson of a day is in its weekday folder, the other lesson
   files there (names starting `RAV_`, `TAS_`, `RABASH_` or `SIHOT_` and a date) are removed. Nothing
   else in the folder is ever removed. Set `ROUTING_REPLACE_OLD=0` to keep them.
6. **Corrected files.** Until the session starts, every run looks up the parent again. When the
   censor's corrected version replaces the published file, its parent (and sha1) changes, and the
   lesson is converted again and replaces the earlier file.

## When

- A weekday folder holds last week's files until that broadcast is over, so a day is written only
  after the same weekday's session a week earlier has ended (+15 min).
- A day whose session has started is left alone.
- At most `ROUTING_MAX_CONVERSIONS` (default 4) conversions per run, nearest days first. launchd
  does not start a run while the previous one is still running.
- If a day is still not complete 6 hours before its session, the email reports it once.

## Email

Sent only when a lesson was routed, re-converted or removed, or a problem appeared or was resolved.
Every email lists the upcoming old lessons with their status, file name, prefix and source.

## Commands

Run on the Mac from `~/Projects/wf-playout`, with the two shares mounted.

```bash
node scripts/lineup-routing.mjs --dry-run                   # what the next run would do; converts and writes nothing
node scripts/lineup-routing.mjs --dry-run --date 2026-12-28 # one broadcast day
node scripts/lineup-routing.mjs                             # the hourly run
node scripts/lineup-routing.mjs --status                    # print the state file
#   --days N (default 7)  --no-email  --verbose
node --test scripts/lineup-routing.test.mjs                 # the logic, with everything faked
```

## Setup

`.env` (see [ENV-VARIABLES.md](ENV-VARIABLES.md#lineup-routing-job-playout-mac-only)):

```bash
MDB_URL=…                                  # MDB REST base, without /rest
ROUTING_BACKUP_ROOT=/Volumes/original/__BACKUP
ROUTING_ROOT=/Volumes/TO FROM
ROUTING_BACKUP_SHARE=smb://10.66.1.30/original   # mounted by the job if the folder is missing
ROUTING_SHARE=smb://10.66.23.180/TO%20FROM      # (the password must be saved in the Mac's keychain)
FFMPEG_PATH=…                              # if ffmpeg is not on the launchd PATH
```

**Trial first.** Point `ROUTING_ROOT` at an empty folder that has `SHIUR-BOKER/1_…` … `7_…`
subfolders, let it run for a few days, and compare its files with Natasha's. Then point it at the
real share.

```bash
cp scripts/org.bb.lineup-routing.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/org.bb.lineup-routing.plist   # runs now, then hourly
tail -f ~/Library/Logs/lineup-routing.log
```

Deploy like the lineup playlists job: copy `scripts/lineup-routing.mjs`, the plist,
`src/shared/lineup-routing-core.mjs` and the shared modules it imports
(`lineup-playlist-core.mjs`, `collection-core.mjs`, `keyframes.js`, `hls-path.js`).

## Not checked yet

Written without access to MDB, the lineup service or the shares. Check on the first dry run:

- MDB's REST paths and auth (`/rest/content_units/?uid=`, `/rest/content_units/{id}/files/`,
  `/rest/files/{id}/`, `/rest/content_units/{id}/collections/`; `MDB_TOKEN` if it needs one).
- That the published file's parent is the file in the backup.
- The RABASH rule against a real lesson from that series.
- `hevc_videotoolbox` on the Mac, and how PlayDeck plays the result.
