// Workflow JS action: write_run_summary
// Final step. Runs whether upstream steps succeeded or failed and records ONE compact bizevent
// (type loadtest.run.summary, id = executionId) plus a console.log line describing the run:
// tests found / selected, rows per step, rows written, tests that returned no data, and per-step errors.
// Query it later:  fetch bizevents | filter event.type == "loadtest.run.summary" | sort timestamp desc
import { execution } from '@dynatrace-sdk/automation-utils';

const EVENT_TYPE = 'loadtest.run.summary';
const EVENT_SOURCE = 'loadtest-workflow'; // must match the OpenPipeline routing rule (event.provider)

const STEPS = {
  find:      'execute_dql-find_finished_tests',
  select:    'execute_js-select_unrecorded_tests',
  perf:      'execute_dql-step_execution_performance',
  services:  'execute_dql-step_execution_services',
  perfOut:   'write-bizevents_step_execution_details_performance',
  svcOut:    'write-bizevents_step_execution_details_services',
  summary:   'execute_dql-test_summary',
  summaryOut:'write-bizevents_test_summary',
};

const errors = [];

// A step that failed or never ran throws when its result is read; record that instead of failing this step.
async function result(ex, key) {
  try {
    return await ex.result(STEPS[key]);
  } catch (e) {
    errors.push({ step: STEPS[key], error: String(e?.message ?? e).slice(0, 300) });
    return null;
  }
}

// Looped steps return an array (one entry per iteration); others return a single object.
const records = (r) => (r == null ? [] : (Array.isArray(r) ? r : [r]).flatMap((x) => x?.records ?? []));
const countBy = (recs) => recs.reduce((m, r) => ((m[r.te_uuid] = (m[r.te_uuid] ?? 0) + 1), m), {});

export default async function ({ executionId }) {
  const ex = await execution(executionId);

  const found    = (await result(ex, 'find'))?.records ?? [];
  const selected = (await result(ex, 'select'))?.tests ?? [];
  const perf     = records(await result(ex, 'perf'));
  const svc      = records(await result(ex, 'services'));
  const summary  = records(await result(ex, 'summary'));
  const perfOut  = await result(ex, 'perfOut');
  const svcOut   = await result(ex, 'svcOut');
  const sumOut   = await result(ex, 'summaryOut');

  const perfBy = countBy(perf), svcBy = countBy(svc), sumBy = countBy(summary);
  // Selected tests whose queries returned nothing (e.g. filter mismatch, spans outside retention)
  const noData = selected
    .filter((t) => !perfBy[t.te_uuid] && !svcBy[t.te_uuid] && !sumBy[t.te_uuid])
    .map((t) => t.test_execution);
  const noSummary = selected.filter((t) => !sumBy[t.te_uuid]).map((t) => t.test_execution);

  const status =
    errors.length > 0 ? 'error'
    : selected.length === 0 ? 'idle'
    : noSummary.length > 0 ? 'partial'
    : 'ok';

  const event = {
    execution_id: executionId,
    status,
    finished_tests_found: found.length,
    tests_selected: selected.length,
    perf_rows: perf.length,
    services_rows: svc.length,
    summary_rows: summary.length,
    perf_written: perfOut?.processed ?? 0,
    services_written: svcOut?.processed ?? 0,
    summary_written: sumOut?.processed ?? 0,
    tests_without_data: noData.length,
    tests_without_summary: noSummary.length,
    error_count: errors.length,
    // nested values are stored as JSON strings in Grail
    selected_tests: JSON.stringify(selected.map((t) => t.test_execution)),
    tests_without_data_list: JSON.stringify(noData),
    errors: JSON.stringify(errors),
  };

  console.log(`RUN SUMMARY ${JSON.stringify(event)}`);

  try {
    const res = await fetch('/platform/classic/environment-api/v2/bizevents/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/cloudevents-batch+json' },
      body: JSON.stringify([{ specversion: '1.0', id: executionId, source: EVENT_SOURCE, type: EVENT_TYPE, ...event }]),
    });
    if (!res.ok) console.warn(`Run summary ingest failed [${res.status}]: ${await res.text()}`);
  } catch (e) {
    console.warn('Run summary ingest failed:', e?.message ?? e);
  }
  return event;
}
