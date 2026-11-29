import React, {Component} from 'react'
import {Button, Checkbox, Input, Label, Message, Segment, Table} from "semantic-ui-react";
import {JSDB_STATE, JSRP_BACKEND} from "../shared/tools";
import {
  DEFAULT_SCHEDULE,
  SCHEDULE_FILE,
  collectionIdFromInput,
  getKmCollection,
  getStudySlots,
  israelToday,
  addDays,
  runSync,
  scheduleKey,
  toHms,
} from "../shared/collection-core.mjs";

// Collection playlists: one saved playlist per recorded-lesson slot (e.g. the evening Zohar
// lesson), filled from a kabbalahmedia collection.
//
// The standing schedule lives on the playout Mac (SCHEDULE_FILE) and is run twice a day by
// scripts/collection-sync.mjs. This HTTPS page cannot reach that machine, so here an operator can
// preview, sync once (same logic, no stored schedule), and copy the command that saves the
// schedule on the Mac.

const TIMEOUT_MS = 60000;

const fetchJson = async (url) => {
  const r = await fetch(url, {signal: AbortSignal.timeout(TIMEOUT_MS)});
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
};

const jsdb = {
  get: async (p) => {
    const r = await fetch(`${JSDB_STATE}/${p}`, {signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`jsdb get ${p}: ${r.status}`);
    return r.json();
  },
  put: async (p, data) => {
    const r = await fetch(`${JSDB_STATE}/${p}`, {
      method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(data), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`jsdb put ${p}: ${r.status}`);
  },
  del: async (p) => {
    const r = await fetch(`${JSDB_STATE}/${p}`, {method: 'DELETE', signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (!r.ok && r.status !== 404) throw new Error(`jsdb delete ${p}: ${r.status}`);
  },
};

// No saveSchedule: a run from here keeps no history. Ownership of the playlists it writes is
// carried by their sync marker, so the Mac job picks them up as its own.
const deps = (extra) => ({fetchJson, jsdb, wfBase: JSRP_BACKEND, by: 'ui', ...extra});

const ACTION_COLOR = {
  create: 'green', update: 'blue', delete: 'red', conflict: 'orange', missing: 'yellow',
  unchanged: null, kept: 'grey', 'on air': 'purple', cleanup: 'brown',
};

const shellQuote = (s) => (/^[A-Za-z0-9_./:-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

class CollectionSchedule extends Component {

  state = {
    form: {
      collectionInput: DEFAULT_SCHEDULE.collectionId,
      studyType: DEFAULT_SCHEDULE.studyType,
      calendarTitle: DEFAULT_SCHEDULE.calendarTitle,
      namePrefix: DEFAULT_SCHEDULE.namePrefix,
      lookaheadDays: DEFAULT_SCHEDULE.lookaheadDays,
      autoplay: DEFAULT_SCHEDULE.autoplay,
      startLesson: '',
      startDate: israelToday(),
    },
    info: null,           // {collectionId, name, count, studyPosition, studyDate}
    preview: null,        // {rows, summary}
    busy: '',
    error: '',
    copied: false,
  };

  setField = (name, value) => {
    this.setState({form: {...this.state.form, [name]: value}, preview: null, copied: false});
  };

  // Collection name and size, plus what the study service currently assigns, so the operator can
  // pick a start lesson that agrees with it.
  loadInfo = async () => {
    const {form} = this.state;
    const collectionId = collectionIdFromInput(form.collectionInput);
    if (!collectionId) {
      this.setState({error: 'Not a collection link or id.'});
      return;
    }
    this.setState({busy: 'info', error: '', info: null});
    try {
      const today = israelToday();
      const [collection, study] = await Promise.all([
        getKmCollection(fetchJson, collectionId),
        getStudySlots(fetchJson, {studyType: form.studyType, collectionId, fromDate: today, toDate: addDays(today, 7)}),
      ]);
      const first = study.slots.find(s => s.state === 'assigned');
      const unit = first && collection.units.find(u => u.id === first.unitIds[0]);
      this.setState({
        busy: '',
        info: {
          collectionId, name: collection.name, count: collection.units.length,
          studyPosition: unit ? unit.position : null, studyDate: first ? first.date : null,
        },
      });
    } catch (ex) {
      this.setState({busy: '', error: `Could not load collection: ${ex.message}`});
    }
  };

  scheduleFromForm = () => {
    const {form, info} = this.state;
    const collectionId = collectionIdFromInput(form.collectionInput);
    if (!collectionId) throw new Error('Not a collection link or id.');
    const startLesson = Number(form.startLesson);
    if (!Number.isInteger(startLesson) || startLesson < 1) throw new Error('Enter the lesson number to start from.');
    if (info && info.collectionId === collectionId && startLesson > info.count) {
      throw new Error(`The collection has only ${info.count} lessons.`);
    }
    return {
      key: scheduleKey(collectionId, form.studyType.trim()),
      collectionId,
      studyType: form.studyType.trim(),
      calendarTitle: form.calendarTitle.trim(),
      namePrefix: form.namePrefix.trim() || DEFAULT_SCHEDULE.namePrefix,
      lookaheadDays: Number(form.lookaheadDays) || DEFAULT_SCHEDULE.lookaheadDays,
      autoplay: !!form.autoplay,
      startLesson,
      startDate: form.startDate || israelToday(),
    };
  };

  // The command that saves this schedule on the playout Mac and syncs it.
  macCommand = () => {
    let s;
    try { s = this.scheduleFromForm(); } catch (ex) { return null; }
    const parts = [
      'node scripts/collection-sync.mjs --save',
      `--collection ${shellQuote(s.collectionId)}`,
      `--start ${s.startLesson}`,
      `--prefix ${shellQuote(s.namePrefix)}`,
      `--days ${s.lookaheadDays}`,
    ];
    if (s.studyType !== DEFAULT_SCHEDULE.studyType) parts.push(`--type ${shellQuote(s.studyType)}`);
    if (s.calendarTitle !== DEFAULT_SCHEDULE.calendarTitle) parts.push(`--title ${shellQuote(s.calendarTitle)}`);
    if (s.startDate > israelToday()) parts.push(`--from ${s.startDate}`);
    if (s.autoplay) parts.push('--autoplay');
    return `cd ~/Projects/wf-playout && ${parts.join(' ')}`;
  };

  run = async (dryRun) => {
    let schedule;
    try { schedule = this.scheduleFromForm(); } catch (ex) { this.setState({error: ex.message}); return; }
    if (!dryRun && !window.confirm(
      `Write playlists named YYYY-MM-DD_${schedule.namePrefix} to the shared playlist store now?\n\n` +
      `This is a one-off run. To keep them coming, save the schedule on the playout Mac with the command shown below.`)) return;
    this.setState({busy: dryRun ? 'preview' : 'sync', error: '', preview: null});
    try {
      const {rows, summary} = await runSync(schedule, deps({dryRun}));
      this.setState({busy: '', preview: {rows, summary}});
      if (!dryRun && this.props.onPlaylistsChanged) this.props.onPlaylistsChanged();
    } catch (ex) {
      this.setState({busy: '', error: `${dryRun ? 'Preview' : 'Sync'} failed: ${ex.message}`});
    }
  };

  copyCommand = async () => {
    const cmd = this.macCommand();
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      this.setState({copied: true});
    } catch (ex) {
      this.setState({error: 'Could not copy; select the command and copy it by hand.'});
    }
  };

  renderPreview() {
    const {preview} = this.state;
    if (!preview) return null;
    const {rows, summary} = preview;
    return (
      <div style={{marginTop: '8px'}}>
        <div style={{marginBottom: '4px'}}>
          {summary.dryRun ? <Label size='small'>Preview — nothing written</Label> : <Label size='small' color='green'>Synced once</Label>}
          {' '}create {summary.created} · update {summary.updated} · delete {summary.deleted} ·
          unchanged {summary.unchanged} · cleaned up {summary.cleaned || 0} · conflicts {summary.conflicts.length} ·
          missing {summary.missing.length}
        </div>
        {summary.warnings.length > 0 && <Message warning size='tiny' list={summary.warnings} />}
        {summary.conflicts.length > 0 && (
          <Message warning size='tiny' list={summary.conflicts.map(c =>
            `${c.playlistName}: ${c.reason} — delete or rename it to let the sync recreate it`)} />
        )}
        <Table compact size='small' celled>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>Date</Table.HeaderCell>
              <Table.HeaderCell>#</Table.HeaderCell>
              <Table.HeaderCell>Lesson</Table.HeaderCell>
              <Table.HeaderCell>Length</Table.HeaderCell>
              <Table.HeaderCell>From</Table.HeaderCell>
              <Table.HeaderCell>Workflow file</Table.HeaderCell>
              <Table.HeaderCell>Action</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {rows.map(r => {
              const slotMin = r.start && r.end
                ? (Number(r.end.slice(0, 2)) * 60 + Number(r.end.slice(3))) - (Number(r.start.slice(0, 2)) * 60 + Number(r.start.slice(3)))
                : null;
              const over = slotMin && r.unitDuration && r.unitDuration > slotMin * 60;
              return (
                <Table.Row key={`${r.date}-${r.playlistName}`}>
                  <Table.Cell>{r.date} {r.start}</Table.Cell>
                  <Table.Cell>{r.position}</Table.Cell>
                  <Table.Cell dir='rtl' style={{fontSize: '12px'}}>{r.unitName || r.unitId}</Table.Cell>
                  <Table.Cell warning={!!over}>
                    {r.unitDuration ? toHms(r.unitDuration) : '—'}
                    {over && <div style={{fontSize: '11px'}}>longer than slot</div>}
                  </Table.Cell>
                  <Table.Cell>{r.source === 'study' ? 'study' : 'projected'}</Table.Cell>
                  <Table.Cell style={{fontSize: '11px'}}>
                    {r.wf ? r.wf.file_name : r.action === 'on air'
                      ? <span style={{color: '#888'}}>no playlist</span>
                      : <span style={{color: '#8a6d00'}}>not in workflow yet</span>}
                  </Table.Cell>
                  <Table.Cell>
                    <Label size='mini' color={ACTION_COLOR[r.action] || undefined}>{r.action}</Label>
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table>
      </div>
    );
  }

  render() {
    const {form, info, busy, error, copied} = this.state;
    const command = this.macCommand();

    return (
      <Segment style={{margin: '12px 0'}}>
        <strong>Collection playlists</strong>
        <div style={{fontSize: '12px', color: '#666', margin: '4px 0 8px'}}>
          The standing schedule is kept on the playout Mac ({SCHEDULE_FILE}) and synced there at 06:00 and 15:00.
          Here you can preview, sync once, and copy the command that saves it.
        </div>
        <Table compact size='small' basic='very'>
          <Table.Body>
            <Table.Row>
              <Table.Cell collapsing>Collection</Table.Cell>
              <Table.Cell colSpan='3'>
                <Input fluid size='small' action placeholder='https://kabbalahmedia.info/he/lessons/series/c/l3SN6LvG'
                       value={form.collectionInput}
                       onChange={(e, {value}) => this.setField('collectionInput', value)}>
                  <input />
                  <Button size='small' loading={busy === 'info'} onClick={this.loadInfo}>Load</Button>
                </Input>
                {info && (
                  <div style={{fontSize: '12px', marginTop: '4px'}}>
                    <span dir='rtl'>{info.name}</span> · {info.count} lessons
                    {info.studyPosition
                      ? <> · study service assigns <strong>#{info.studyPosition}</strong> on {info.studyDate}</>
                      : <> · no study assignment in the next 7 days</>}
                  </div>
                )}
              </Table.Cell>
            </Table.Row>
            <Table.Row>
              <Table.Cell>Start lesson #</Table.Cell>
              <Table.Cell>
                <Input size='small' type='number' min='1' placeholder='required' value={form.startLesson}
                       onChange={(e, {value}) => this.setField('startLesson', value)} />
              </Table.Cell>
              <Table.Cell collapsing>From date</Table.Cell>
              <Table.Cell>
                <Input size='small' type='date' value={form.startDate}
                       onChange={(e, {value}) => this.setField('startDate', value)} />
              </Table.Cell>
            </Table.Row>
            <Table.Row>
              <Table.Cell>Study type</Table.Cell>
              <Table.Cell>
                <Input size='small' value={form.studyType}
                       onChange={(e, {value}) => this.setField('studyType', value)} />
              </Table.Cell>
              <Table.Cell>Calendar title</Table.Cell>
              <Table.Cell>
                <Input size='small' value={form.calendarTitle}
                       onChange={(e, {value}) => this.setField('calendarTitle', value)} />
              </Table.Cell>
            </Table.Row>
            <Table.Row>
              <Table.Cell>Days ahead</Table.Cell>
              <Table.Cell>
                <Input size='small' type='number' min='1' max='60' value={form.lookaheadDays}
                       onChange={(e, {value}) => this.setField('lookaheadDays', value)} />
              </Table.Cell>
              <Table.Cell>Name prefix</Table.Cell>
              <Table.Cell>
                <Input size='small' value={form.namePrefix} label={{basic: true, content: 'YYYY-MM-DD_'}}
                       onChange={(e, {value}) => this.setField('namePrefix', value)} />
              </Table.Cell>
            </Table.Row>
            <Table.Row>
              <Table.Cell>Autoplay</Table.Cell>
              <Table.Cell colSpan='3'>
                <Checkbox toggle checked={!!form.autoplay}
                          label='start on air automatically at the slot time (old PlayOut page only)'
                          onChange={() => this.setField('autoplay', !form.autoplay)} />
              </Table.Cell>
            </Table.Row>
          </Table.Body>
        </Table>

        {error && <Message negative size='tiny'>{error}</Message>}

        <div style={{display: 'flex', gap: '6px'}}>
          <Button size='small' loading={busy === 'preview'} disabled={!!busy} onClick={() => this.run(true)}>Preview</Button>
          <Button size='small' color='green' loading={busy === 'sync'} disabled={!!busy} onClick={() => this.run(false)}>Sync once</Button>
        </div>

        {command && (
          <div style={{marginTop: '10px'}}>
            <div style={{fontSize: '12px', marginBottom: '4px'}}>
              Save this schedule on the playout Mac (<code>ssh shidur@10.66.1.82</code>):
            </div>
            <div style={{display: 'flex', gap: '6px', alignItems: 'flex-start'}}>
              <pre style={{flex: 1, margin: 0, padding: '6px 8px', background: '#f6f8fa', border: '1px solid #ddd',
                           borderRadius: '4px', fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-all'}}>{command}</pre>
              <Button size='mini' onClick={this.copyCommand}>{copied ? 'Copied' : 'Copy'}</Button>
            </div>
          </div>
        )}

        {this.renderPreview()}
      </Segment>
    );
  }
}

export default CollectionSchedule;
