"use strict";

const elements = {
  baseline: document.querySelector("#baseline-run"),
  candidate: document.querySelector("#candidate-run"),
  swap: document.querySelector("#swap-runs"),
  notice: document.querySelector("#compare-notice"),
  comparison: document.querySelector("#comparison"),
  empty: document.querySelector("#compare-empty"),
  heading: document.querySelector("#comparison-heading"),
  environmentWarning: document.querySelector("#environment-warning"),
  overall: document.querySelector("#comparison-overall"),
  benchmarks: document.querySelector("#benchmark-comparisons"),
  search: document.querySelector("#compare-search"),
  regressionsOnly: document.querySelector("#regressions-only"),
};

const state = {
  runs: [],
  baseline: null,
  candidate: null,
  comparisons: [],
  sortBySuite: new Map(),
  openSuites: new Set(),
};

function formatDuration(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const seconds = Number(value);
  if (seconds < 60) return `${seconds.toFixed(seconds % 1 ? 2 : 0)}s`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.round(seconds % 60);
  return hours ? `${hours}h ${minutes}m ${secs}s` : `${minutes}m ${secs}s`;
}

function rowVerdict(row) {
  if (!row.counted) return `Within ${TIME_NOISE_SECONDS} s`;
  return verdict(row.improvement);
}

function verdict(improvement) {
  if (improvement > 0.05) return `${improvement.toFixed(2)}% less time`;
  if (improvement < -0.05) return `${Math.abs(improvement).toFixed(2)}% more time`;
  return "No material change";
}

function showNotice(message, isError = false) {
  elements.notice.textContent = message;
  elements.notice.className = isError ? "notice error" : "notice";
  elements.notice.hidden = false;
}

function clearNotice() {
  elements.notice.hidden = true;
  elements.notice.textContent = "";
}

function loadBundle(run) {
  return loadRunBundle(run);
}

// Commit of the benchmark's own repository (e.g. s2n_bignum_commit), as
// recorded in its report. HOL Light's commit is shown in the heading instead.
function benchmarkCommit(report) {
  const data = report?.data || {};
  const key = Object.keys(data).find(
    (name) => name.endsWith("_commit") && name !== "hol_light_commit",
  );
  return key ? data[key] : null;
}

function compareReport(label, baselineReport, candidateReport) {
  const baselineTests = new Map(
    (baselineReport?.data.tests || []).map((test) => [test.name, test]),
  );
  const candidateTests = new Map(
    (candidateReport?.data.tests || []).map((test) => [test.name, test]),
  );
  const names = [...new Set([...baselineTests.keys(), ...candidateTests.keys()])].sort();
  const rows = names.map((name) => {
    const baseline = baselineTests.get(name);
    const candidate = candidateTests.get(name);
    if (!comparableTest(baseline, candidate)) {
      return {
        name,
        baseline,
        candidate,
        comparable: false,
        failing: candidate?.status === "fail",
        reason: `${baseline?.status || "absent"} → ${candidate?.status || "absent"}`,
      };
    }
    const baselineSeconds = Number(baseline.elapsed_seconds);
    const candidateSeconds = Number(candidate.elapsed_seconds);
    const ratio = baselineSeconds / candidateSeconds;
    const improvement = improvementFromRatio(ratio);
    return {
      name,
      baseline,
      candidate,
      comparable: true,
      // Counted in speed averages and faster/slower: changed by more than
      // TIME_NOISE_SECONDS.
      counted: timeChangeIsSignificant(baselineSeconds, candidateSeconds),
      baselineSeconds,
      candidateSeconds,
      ratio,
      improvement,
    };
  });
  const comparable = rows.filter((row) => row.comparable);
  const counted = comparable.filter((row) => row.counted);
  // Peak memory of the whole report in each run; a ratio above 1 means the
  // comparison run used less.
  const baselineMemory = peakMemory(baselineReport?.data);
  const candidateMemory = peakMemory(candidateReport?.data);
  const ratio = geometricMean(counted.map((row) => row.ratio));
  const faster = counted.filter((row) => row.improvement > 0.05).length;
  const slower = counted.filter((row) => row.improvement < -0.05).length;
  // Classify tests that could not be timed against each other.
  let added = 0;
  let removed = 0;
  let skipped = 0;
  let untimed = 0;
  const otherChanges = new Map();
  for (const row of rows) {
    if (row.comparable) continue;
    if (!row.baseline) added += 1;
    else if (!row.candidate) removed += 1;
    else if (row.baseline.status === "skip" && row.candidate.status === "skip") skipped += 1;
    // Passed in both runs, but one of them has no positive elapsed time.
    else if (row.baseline.status === "pass" && row.candidate.status === "pass") untimed += 1;
    else otherChanges.set(row.reason, (otherChanges.get(row.reason) || 0) + 1);
  }
  return {
    label,
    failing: rows.filter((row) => row.failing).length,
    baselineMemory,
    candidateMemory,
    memoryRatio: baselineMemory !== null && candidateMemory !== null
      ? baselineMemory / candidateMemory
      : null,
    baselineCommit: benchmarkCommit(baselineReport),
    candidateCommit: benchmarkCommit(candidateReport),
    rows,
    comparable,
    counted,
    ratio,
    improvement: ratio === null ? null : improvementFromRatio(ratio),
    baselineTotal: comparable.reduce((sum, row) => sum + row.baselineSeconds, 0),
    candidateTotal: comparable.reduce((sum, row) => sum + row.candidateSeconds, 0),
    faster,
    slower,
    same: comparable.length - faster - slower,
    added,
    removed,
    skipped,
    untimed,
    otherChanges: [...otherChanges.entries()].sort((left, right) => right[1] - left[1]),
  };
}

function buildComparisons(baselineBundle, candidateBundle) {
  const labels = [...new Set([
    ...baselineBundle.reports.map((report) => report.label),
    ...candidateBundle.reports.map((report) => report.label),
  ])];
  return labels.map((label) => compareReport(
    label,
    baselineBundle.reports.find((report) => report.label === label),
    candidateBundle.reports.find((report) => report.label === label),
  ));
}

function commitLink(bundle) {
  const hash = bundle.manifest.hol_light_commit;
  const repository = bundle.manifest.repositories?.["HOL Light"];
  const link = makeElement("a", "commit-link", shortHash(hash));
  link.href = repository ? `${repository}/commit/${hash}` : "#";
  link.title = hash;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function renderHeading() {
  elements.heading.replaceChildren();
  const baseline = makeElement("div", "comparison-run");
  baseline.append(
    makeElement("span", "comparison-label", "Baseline"),
    commitLink(state.baseline),
    makeElement("span", "comparison-runtime", `OCaml ${state.baseline.manifest.ocaml_version || "unknown"}`),
  );
  const arrow = makeElement("span", "comparison-arrow", "→");
  const candidate = makeElement("div", "comparison-run");
  candidate.append(
    makeElement("span", "comparison-label", "Comparison"),
    commitLink(state.candidate),
    makeElement("span", "comparison-runtime", `OCaml ${state.candidate.manifest.ocaml_version || "unknown"}`),
  );
  elements.heading.append(baseline, arrow, candidate);

  const notes = [
    ...(state.baseline.manifest.notes || []).map((note) => `Baseline: ${note}`),
    ...(state.candidate.manifest.notes || []).map((note) => `Comparison: ${note}`),
  ];
  if (notes.length) {
    const list = makeElement("ul", "run-notes");
    list.setAttribute("aria-label", "Run notes");
    for (const note of notes) list.append(makeElement("li", "", note));
    elements.heading.append(list);
  }
}

function machineForRun(bundle) {
  return bundle.reports.find((report) => report.data.machine)?.data.machine || {};
}

function formatMemory(machine) {
  if (machine.memory_total_gib !== null && machine.memory_total_gib !== undefined) {
    return `${machine.memory_total_gib} GiB`;
  }
  return machine.memory_total_bytes ?? "unknown";
}

// The kernel's MemTotal shifts by a few KiB between boots of the same
// machine, so only a difference of more than 1% counts as different RAM.
function memoryDiffers(baseline, candidate) {
  const left = Number(baseline.memory_total_bytes);
  const right = Number(candidate.memory_total_bytes);
  if (!(left > 0) || !(right > 0)) {
    return baseline.memory_total_bytes !== candidate.memory_total_bytes;
  }
  return Math.abs(left - right) > 0.01 * Math.max(left, right);
}

function renderEnvironmentWarning() {
  const baseline = machineForRun(state.baseline);
  const candidate = machineForRun(state.candidate);
  const differences = [];

  if (baseline.cpu_brand !== candidate.cpu_brand) {
    differences.push(`CPU: ${baseline.cpu_brand || "unknown"} → ${candidate.cpu_brand || "unknown"}`);
  }
  if (baseline.architecture !== candidate.architecture) {
    differences.push(`architecture: ${baseline.architecture || "unknown"} → ${candidate.architecture || "unknown"}`);
  }
  if (memoryDiffers(baseline, candidate)) {
    differences.push(`RAM: ${formatMemory(baseline)} → ${formatMemory(candidate)}`);
  }
  const baselineOcaml = state.baseline.manifest.ocaml_version;
  const candidateOcaml = state.candidate.manifest.ocaml_version;
  if (baselineOcaml !== candidateOcaml) {
    differences.push(`OCaml: ${baselineOcaml || "unknown"} → ${candidateOcaml || "unknown"}`);
  }

  elements.environmentWarning.replaceChildren();
  if (!differences.length) {
    elements.environmentWarning.hidden = true;
    return;
  }

  elements.environmentWarning.append(
    makeElement("strong", "", "Different run environments. "),
    document.createTextNode(`${differences.join("; ")}. Performance results may not be directly comparable.`),
  );
  elements.environmentWarning.hidden = false;
}

function metricCard(label, value, detail, className = "") {
  const card = makeElement("div", `metric-card ${className}`.trim());
  card.append(
    makeElement("span", "metric-label", label),
    makeElement("strong", "metric-value", value),
    makeElement("span", "metric-detail", detail),
  );
  return card;
}

function renderOverall() {
  elements.overall.replaceChildren();
  const comparable = state.comparisons.flatMap((comparison) => comparison.comparable);
  const counted = comparable.filter((row) => row.counted);
  const ratio = geometricMean(counted.map((row) => row.ratio));
  const improvement = ratio === null ? null : improvementFromRatio(ratio);
  const faster = counted.filter((row) => row.improvement > 0.05).length;
  const slower = counted.filter((row) => row.improvement < -0.05).length;
  const baselineTotal = comparable.reduce((sum, row) => sum + row.baselineSeconds, 0);
  const candidateTotal = comparable.reduce((sum, row) => sum + row.candidateSeconds, 0);
  const aggregateRatio = candidateTotal > 0 ? baselineTotal / candidateTotal : null;

  // Peak memory is compared per report, over the reports that recorded it in
  // both runs.
  const withMemory = state.comparisons.filter((comparison) => comparison.memoryRatio !== null);
  const memoryRatio = geometricMean(withMemory.map((comparison) => comparison.memoryRatio));
  const baselineMemory = withMemory.reduce((sum, comparison) => sum + comparison.baselineMemory, 0);
  const candidateMemory = withMemory.reduce((sum, comparison) => sum + comparison.candidateMemory, 0);
  const aggregateMemoryRatio = candidateMemory > 0 ? baselineMemory / candidateMemory : null;
  const memoryClass = (value) => (value === null ? "" : performanceClass(improvementFromRatio(value)));

  elements.overall.append(
    metricCard(
      "Comparable tests",
      comparable.length.toLocaleString(),
      `${faster} faster · ${slower} slower · ${comparable.length - faster - slower} unchanged`,
    ),
    metricCard(
      "Geometric mean speed ratio",
      ratio === null ? "—" : formatRatio(ratio),
      ratio === null
        ? `No test changed by more than ${TIME_NOISE_SECONDS} s`
        : `${formatSignedPercent(improvement)} over ${counted.length.toLocaleString()} tests that changed by more than ${TIME_NOISE_SECONDS} s. Above 1.0× means the comparison is faster`,
      improvement === null ? "" : performanceClass(improvement),
    ),
    metricCard(
      "Geometric mean max. memory ratio",
      memoryRatio === null ? "—" : formatRatio(memoryRatio),
      memoryRatio === null
        ? "Peak memory was not recorded in both runs"
        : `Over ${withMemory.length} reports. Above 1.0× means the comparison uses less memory`,
      memoryClass(memoryRatio),
    ),
    metricCard(
      "Aggregate time ratio",
      aggregateRatio === null ? "—" : formatRatio(aggregateRatio),
      `${formatDuration(baselineTotal)} → ${formatDuration(candidateTotal)}`,
      aggregateRatio === null ? "" : performanceClass(improvementFromRatio(aggregateRatio)),
    ),
    metricCard(
      "Aggregate max. memory ratio",
      aggregateMemoryRatio === null ? "—" : formatRatio(aggregateMemoryRatio),
      aggregateMemoryRatio === null
        ? "Peak memory was not recorded in both runs"
        : `${formatPeakMemory(baselineMemory)} → ${formatPeakMemory(candidateMemory)}, summed over the reports' peaks`,
      memoryClass(aggregateMemoryRatio),
    ),
  );
}

function makeComparisonRow(row) {
  const tr = document.createElement("tr");
  tr.append(makeElement("td", "test-name", row.name));
  tr.append(makeElement("td", "numeric", formatDuration(row.baseline?.elapsed_seconds)));
  tr.append(makeElement("td", "numeric", formatDuration(row.candidate?.elapsed_seconds)));
  if (row.comparable) {
    const className = row.counted ? performanceClass(row.improvement) : "perf-same";
    tr.append(makeElement("td", `numeric ${className}`, formatSignedPercent(row.improvement)));
    tr.append(makeElement("td", `numeric ${className}`, formatRatio(row.ratio)));
    tr.append(makeElement("td", className, rowVerdict(row)));
  } else if (row.failing) {
    tr.className = "failing-test";
    tr.append(makeElement("td", "numeric", "—"));
    tr.append(makeElement("td", "numeric", "—"));
    const result = makeElement("td", "");
    result.append(makeElement("span", "status-pill status-fail", row.reason));
    tr.append(result);
  } else {
    tr.className = "not-comparable";
    tr.append(makeElement("td", "numeric", "—"));
    tr.append(makeElement("td", "numeric", "—"));
    tr.append(makeElement("td", "", row.reason));
  }
  return tr;
}

function sortValue(row, key) {
  if (key === "name") return row.name;
  if (key === "baseline") return row.comparable ? row.baselineSeconds : null;
  if (key === "candidate") return row.comparable ? row.candidateSeconds : null;
  if (key === "improvement") return row.comparable ? row.improvement : null;
  if (key === "ratio") return row.comparable ? row.ratio : null;
  if (key === "result") return row.comparable ? rowVerdict(row) : row.reason;
  return null;
}

function sortedRows(rows, sort) {
  return [...rows].sort((left, right) => {
    // Tests that fail in the comparison run always come first.
    if (Boolean(left.failing) !== Boolean(right.failing)) return left.failing ? -1 : 1;
    const leftValue = sortValue(left, sort.key);
    const rightValue = sortValue(right, sort.key);
    const leftMissing = leftValue === null || leftValue === undefined;
    const rightMissing = rightValue === null || rightValue === undefined;
    if (leftMissing !== rightMissing) return leftMissing ? 1 : -1;
    if (leftMissing && rightMissing) return left.name.localeCompare(right.name);

    let order;
    if (typeof leftValue === "number" && typeof rightValue === "number") {
      order = leftValue - rightValue;
    } else {
      order = String(leftValue).localeCompare(String(rightValue));
    }
    if (order === 0) order = left.name.localeCompare(right.name);
    return sort.direction === "asc" ? order : -order;
  });
}

function sortableHeader(title, key, numeric, comparison) {
  const current = state.sortBySuite.get(comparison.label) || {
    key: "ratio",
    direction: "desc",
  };
  const active = current.key === key;
  const th = makeElement("th", numeric ? "numeric" : "");
  th.setAttribute(
    "aria-sort",
    active ? (current.direction === "asc" ? "ascending" : "descending") : "none",
  );
  const button = makeElement(
    "button",
    `sort-button${active ? ` active sort-${current.direction}` : ""}`,
    title,
  );
  button.type = "button";
  button.setAttribute(
    "aria-label",
    active
      ? `${title}, sorted ${current.direction === "asc" ? "ascending" : "descending"}`
      : `${title}, not currently sorted`,
  );
  button.append(makeElement("span", "sort-indicator"));
  button.addEventListener("click", () => {
    const previous = state.sortBySuite.get(comparison.label) || {
      key: "ratio",
      direction: "desc",
    };
    const defaultDirection = ["name", "result"].includes(key) ? "asc" : "desc";
    state.sortBySuite.set(comparison.label, {
      key,
      direction: previous.key === key
        ? (previous.direction === "asc" ? "desc" : "asc")
        : defaultDirection,
    });
    state.openSuites.add(comparison.label);
    renderBenchmarks();
  });
  th.append(button);
  return th;
}

function renderBenchmarks() {
  elements.benchmarks.replaceChildren();
  const query = elements.search.value.trim().toLowerCase();
  const slowerOnly = elements.regressionsOnly.checked;

  // Same order as the per-benchmark page.
  const comparisons = [...state.comparisons].sort(
    (left, right) => reportPosition(left.label) - reportPosition(right.label),
  );

  for (const comparison of comparisons) {
    const filteredRows = comparison.rows.filter((row) => {
      if (query && !`${comparison.label} ${row.name}`.toLowerCase().includes(query)) return false;
      if (slowerOnly && (!row.counted || row.improvement >= -0.05)) return false;
      return true;
    });
    const sort = state.sortBySuite.get(comparison.label) || {
      key: "ratio",
      direction: "desc",
    };
    const rows = sortedRows(filteredRows, sort);
    if (!rows.length) continue;

    const details = makeElement("details", "comparison-suite");
    details.open = Boolean(query) || slowerOnly || state.openSuites.has(comparison.label);
    if (comparison.failing) details.classList.add("has-failures");
    details.addEventListener("toggle", () => {
      if (query || slowerOnly) return;
      if (details.open) state.openSuites.add(comparison.label);
      else state.openSuites.delete(comparison.label);
    });
    const summary = document.createElement("summary");
    const summaryMain = makeElement("span", "comparison-summary-main");
    summaryMain.append(
      makeElement("strong", "", comparison.label),
      makeElement("span", "", `${comparison.comparable.length} comparable tests`),
    );
    if (comparison.failing) {
      summaryMain.append(makeElement(
        "span",
        "status-pill status-fail",
        `${comparison.failing} failing`,
      ));
    }
    if (
      comparison.baselineCommit
      && comparison.candidateCommit
      && comparison.baselineCommit !== comparison.candidateCommit
    ) {
      const difference = makeElement(
        "span",
        "commit-difference",
        `commits are different: ${shortHash(comparison.baselineCommit)} vs. ${shortHash(comparison.candidateCommit)}`,
      );
      difference.title = `${comparison.baselineCommit} vs. ${comparison.candidateCommit}`;
      summaryMain.append(difference);
    }
    const summaryMetric = makeElement(
      "span",
      `comparison-summary-metric ${comparison.improvement === null ? "" : performanceClass(comparison.improvement)}`,
      comparison.improvement !== null
        ? `${formatSignedPercent(comparison.improvement)} · ${formatRatio(comparison.ratio)}`
        : comparison.comparable.length
          ? `No change beyond ${TIME_NOISE_SECONDS} s`
          : "No comparable timing",
    );
    const memoryMetric = makeElement(
      "span",
      `comparison-summary-metric ${comparison.memoryRatio === null ? "" : performanceClass(improvementFromRatio(comparison.memoryRatio))}`,
      comparison.memoryRatio === null
        ? "Max. memory —"
        : `Max. memory ${formatPeakMemory(comparison.baselineMemory)} → ${formatPeakMemory(comparison.candidateMemory)} · ${formatRatio(comparison.memoryRatio)}`,
    );
    if (comparison.memoryRatio === null) memoryMetric.title = "Peak memory was not recorded in both runs";
    const summaryMetrics = makeElement("span", "comparison-summary-metrics");
    summaryMetrics.append(summaryMetric, memoryMetric);
    summary.append(summaryMain, summaryMetrics);
    details.append(summary);

    const stats = makeElement("div", "comparison-suite-stats");
    stats.append(
      makeElement("span", "", `${comparison.faster} faster`),
      makeElement("span", "", `${comparison.slower} slower`),
      makeElement("span", "", `${comparison.same} unchanged`),
      makeElement("span", "", `${comparison.added} added`),
      ...(comparison.removed ? [makeElement("span", "", `${comparison.removed} removed`)] : []),
      makeElement("span", "", `${comparison.skipped} skipped in both`),
      ...(comparison.untimed ? [makeElement("span", "", `${comparison.untimed} passed without timing`)] : []),
      ...comparison.otherChanges.map(([reason, count]) => makeElement("span", "", `${count} ${reason}`)),
      makeElement("span", "", `Aggregate: ${formatDuration(comparison.baselineTotal)} → ${formatDuration(comparison.candidateTotal)}`),
    );
    details.append(stats);

    const tableWrap = makeElement("div", "table-wrap comparison-table-wrap");
    const table = document.createElement("table");
    table.className = "comparison-table";
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const [title, key, numeric] of [
      ["Test", "name", false],
      ["Baseline", "baseline", true],
      ["Comparison", "candidate", true],
      ["Time saved", "improvement", true],
      ["Speed ratio", "ratio", true],
      ["Result", "result", false],
    ]) {
      headRow.append(sortableHeader(title, key, numeric, comparison));
    }
    thead.append(headRow);
    const tbody = document.createElement("tbody");
    for (const row of rows) tbody.append(makeComparisonRow(row));
    table.append(thead, tbody);
    tableWrap.append(table);
    details.append(tableWrap);
    elements.benchmarks.append(details);
  }

  if (!elements.benchmarks.children.length) {
    elements.benchmarks.append(makeElement("div", "empty-results", "No results match the current filters."));
  }
}

function renderComparison() {
  state.comparisons = buildComparisons(state.baseline, state.candidate);
  // Expand suites with failing tests so the failures are visible right away.
  for (const comparison of state.comparisons) {
    if (comparison.failing) state.openSuites.add(comparison.label);
  }
  elements.empty.hidden = true;
  elements.comparison.hidden = false;
  renderHeading();
  renderEnvironmentWarning();
  renderOverall();
  renderBenchmarks();
}

function updateComparisonUrl(baselineId, candidateId) {
  const url = new URL(window.location.href);
  url.searchParams.set("baseline", baselineId);
  url.searchParams.set("comparison", candidateId);
  window.history.replaceState(null, "", url);
  document.title = `${shortHash(baselineId.split("-").at(-1))} vs ${shortHash(candidateId.split("-").at(-1))} · HOL benchmark comparison`;
}

async function compareSelected() {
  clearNotice();
  const baselineId = elements.baseline.value;
  const candidateId = elements.candidate.value;
  if (!baselineId || !candidateId) return;
  if (baselineId === candidateId) {
    elements.comparison.hidden = true;
    elements.empty.hidden = false;
    showNotice("Choose two different runs.", true);
    return;
  }

  elements.baseline.disabled = true;
  elements.candidate.disabled = true;
  elements.swap.disabled = true;
  try {
    const baselineRun = state.runs.find((run) => run.id === baselineId);
    const candidateRun = state.runs.find((run) => run.id === candidateId);
    if (!baselineRun || !candidateRun) {
      throw new Error("The URL names a run that is not present in runs.json");
    }
    updateComparisonUrl(baselineId, candidateId);
    [state.baseline, state.candidate] = await Promise.all([
      loadBundle(baselineRun),
      loadBundle(candidateRun),
    ]);
    state.sortBySuite.clear();
    state.openSuites.clear();
    renderComparison();
  } catch (error) {
    showNotice(`Could not compare runs: ${error.message}`, true);
  } finally {
    elements.baseline.disabled = false;
    elements.candidate.disabled = false;
    elements.swap.disabled = false;
  }
}

function populateSelectors(runs) {
  for (const select of [elements.baseline, elements.candidate]) {
    select.replaceChildren();
    for (const run of runs) select.add(new Option(runLabel(run), run.id));
    select.disabled = false;
  }
  elements.swap.disabled = runs.length < 2;
  if (runs.length >= 2) {
    const params = new URL(window.location.href).searchParams;
    const requestedBaseline = params.get("baseline");
    const requestedCandidate = params.get("comparison");
    const validIds = new Set(runs.map((run) => run.id));
    const baselineId = validIds.has(requestedBaseline) ? requestedBaseline : runs[1].id;
    const candidateId = validIds.has(requestedCandidate) ? requestedCandidate : runs[0].id;

    if (baselineId !== candidateId) {
      elements.baseline.value = baselineId;
      elements.candidate.value = candidateId;
    } else {
      elements.baseline.value = runs[1].id;
      elements.candidate.value = runs[0].id;
    }
  }
}

async function initialize() {
  try {
    state.runs = (await fetchJson(new URL("runs.json", resultsRoot))).runs || [];
  } catch (error) {
    state.runs = [];
    showNotice(`Could not load runs.json: ${error.message}`, true);
  }

  populateSelectors(state.runs);
  if (state.runs.length >= 2) {
    await compareSelected();
  } else {
    elements.empty.hidden = false;
  }
}

elements.baseline.addEventListener("change", compareSelected);
elements.candidate.addEventListener("change", compareSelected);
elements.swap.addEventListener("click", () => {
  const baseline = elements.baseline.value;
  elements.baseline.value = elements.candidate.value;
  elements.candidate.value = baseline;
  compareSelected();
});
elements.search.addEventListener("input", renderBenchmarks);
elements.regressionsOnly.addEventListener("change", renderBenchmarks);

initialize();
