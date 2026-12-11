const state = {
  principal: null,
  tools: [],
  view: 'pending',
  items: [],
  nextCursor: null,
  selectedId: null,
  auditItems: [],
  auditCursor: null,
};

const els = {
  sessionBar: document.getElementById('session-bar'),
  principalActor: document.getElementById('principal-actor'),
  principalTenant: document.getElementById('principal-tenant'),
  principalRoles: document.getElementById('principal-roles'),
  signOutBtn: document.getElementById('sign-out-btn'),
  liveStatus: document.getElementById('live-status'),
  authView: document.getElementById('auth-view'),
  loginForm: document.getElementById('login-form'),
  tokenInput: document.getElementById('token-input'),
  authError: document.getElementById('auth-error'),
  signInBtn: document.getElementById('sign-in-btn'),
  appView: document.getElementById('app-view'),
  globalBanner: document.getElementById('global-banner'),
  filterToolbar: document.getElementById('filter-toolbar'),
  approvalFilters: document.getElementById('approval-filters'),
  executionFilters: document.getElementById('execution-filters'),
  filterState: document.getElementById('filter-state'),
  filterTool: document.getElementById('filter-tool'),
  filterActor: document.getElementById('filter-actor'),
  filterExecStatus: document.getElementById('filter-exec-status'),
  filterUnresolved: document.getElementById('filter-unresolved'),
  refreshBtn: document.getElementById('refresh-btn'),
  splitLayout: document.getElementById('split-layout'),
  listLoading: document.getElementById('list-loading'),
  listEmpty: document.getElementById('list-empty'),
  listEmptyText: document.getElementById('list-empty-text'),
  recordList: document.getElementById('record-list'),
  loadMoreBtn: document.getElementById('load-more-btn'),
  detailEmpty: document.getElementById('detail-empty'),
  detailContent: document.getElementById('detail-content'),
  auditTabBtn: document.getElementById('audit-tab-btn'),
  auditPane: document.getElementById('audit-pane'),
  auditLoading: document.getElementById('audit-loading'),
  auditEmpty: document.getElementById('audit-empty'),
  auditTable: document.getElementById('audit-table'),
  auditTbody: document.getElementById('audit-tbody'),
  auditLoadMoreBtn: document.getElementById('audit-load-more-btn'),
};

function announce(message) {
  els.liveStatus.textContent = message;
}

function showBanner(type, message) {
  els.globalBanner.className = `alert alert-${type}`;
  els.globalBanner.textContent = message;
  els.globalBanner.hidden = false;
  announce(message);
}

function clearBanner() {
  els.globalBanner.hidden = true;
  els.globalBanner.textContent = '';
}

function formatTime(ms) {
  if (typeof ms !== 'number') return '—';
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

function hasRole(role) {
  return Boolean(state.principal && state.principal.roles.includes(role));
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = String(text ?? '');
  return div.innerHTML;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const err = new Error(payload?.error?.message || `Request failed (${response.status})`);
    err.status = response.status;
    err.code = payload?.error?.code || 'request_failed';
    err.details = payload?.error?.details || null;
    throw err;
  }
  return payload;
}

function renderPrincipal() {
  if (!state.principal) {
    els.sessionBar.hidden = true;
    els.authView.hidden = false;
    els.appView.hidden = true;
    return;
  }
  els.principalActor.textContent = state.principal.actor;
  els.principalTenant.textContent = `tenant:${state.principal.tenant}`;
  els.principalRoles.textContent = state.principal.roles.join(', ');
  els.sessionBar.hidden = false;
  els.authView.hidden = true;
  els.appView.hidden = false;
  els.auditTabBtn.hidden = !hasRole('operator');
}

function renderToolsFilter() {
  const current = els.filterTool.value;
  els.filterTool.innerHTML = '<option value="">All tools</option>';
  for (const tool of state.tools) {
    const opt = document.createElement('option');
    opt.value = tool.name;
    opt.textContent = tool.name;
    els.filterTool.appendChild(opt);
  }
  els.filterTool.value = current;
}

function badgeHtml(label, cls) {
  return `<span class="badge badge-${escapeHtml(cls)}">${escapeHtml(label)}</span>`;
}

function renderRecordList() {
  els.recordList.innerHTML = '';
  if (state.items.length === 0) {
    els.listEmpty.hidden = false;
    els.listEmptyText.textContent =
      state.view === 'pending'
        ? 'No pending approvals require review.'
        : state.view === 'executions'
          ? 'No executions match the current filters.'
          : 'No approvals match the current filters.';
    els.loadMoreBtn.hidden = true;
    return;
  }
  els.listEmpty.hidden = true;

  for (const item of state.items) {
    const li = document.createElement('li');
    li.className = 'record-item';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'record-btn';
    btn.setAttribute('aria-current', item.id === state.selectedId ? 'true' : 'false');

    if (state.view === 'executions') {
      btn.innerHTML = `
        <div class="record-top">
          <span class="record-tool">${escapeHtml(item.tool)}</span>
          ${badgeHtml(item.status, item.status)}
        </div>
        <div class="record-meta">
          <span>Provider: ${escapeHtml(item.providerName)}</span>
          <span>Attempts: ${escapeHtml(item.attemptCount)}/${escapeHtml(item.maxAttempts)}</span>
        </div>
        <div class="record-meta">
          <span class="mono">${escapeHtml(item.id.slice(0, 12))}</span>
          <span>${escapeHtml(formatTime(item.createdAt))}</span>
        </div>
      `;
    } else {
      const stateBadge = item.isExpired
        ? `${badgeHtml(item.state, item.state)} ${badgeHtml('expired', 'expired')}`
        : badgeHtml(item.state, item.state);
      btn.innerHTML = `
        <div class="record-top">
          <span class="record-tool">${escapeHtml(item.tool)}</span>
          <span>${stateBadge}</span>
        </div>
        <div class="record-meta">
          <span>Actor: ${escapeHtml(item.actor)}</span>
          <span>Expires: ${escapeHtml(formatTime(item.expiresAt))}</span>
        </div>
        <div class="record-meta">
          <span class="mono">${escapeHtml(item.id.slice(0, 12))}</span>
          <span>${escapeHtml(formatTime(item.createdAt))}</span>
        </div>
      `;
    }

    btn.addEventListener('click', () => {
      void selectRecord(item.id);
    });
    li.appendChild(btn);
    els.recordList.appendChild(li);
  }

  els.loadMoreBtn.hidden = !state.nextCursor;
}

async function selectRecord(id) {
  state.selectedId = id;
  els.splitLayout.classList.add('mobile-detail-open');
  renderRecordList();
  els.detailEmpty.hidden = true;
  els.detailContent.hidden = false;
  els.detailContent.innerHTML = '<div class="loading-box">Loading details...</div>';

  try {
    if (state.view === 'executions') {
      const data = await api(`/v1/executions/${encodeURIComponent(id)}`);
      renderExecutionDetail(data.execution, data.attempts);
    } else {
      const data = await api(`/v1/approvals/${encodeURIComponent(id)}`);
      renderApprovalDetail(data.approval, data.execution, data.attempts, data.audit);
    }
  } catch (error) {
    els.detailContent.innerHTML = `<div class="alert alert-error" role="alert">${escapeHtml(error.message)}</div>`;
  }
}

function renderApprovalDetail(approval, execution, attempts, audit) {
  const isSelf = state.principal && approval.actor === state.principal.actor;
  const canApprove = hasRole('reviewer') && approval.state === 'pending' && !approval.isExpired && !isSelf;
  const canReject = hasRole('reviewer') && approval.state === 'pending' && !approval.isExpired;
  const canRevoke = hasRole('reviewer') || hasRole('operator')
    ? approval.state === 'pending' || approval.state === 'approved'
    : false;

  const summaryHtml =
    approval.summary && approval.summary.length > 0
      ? `<dl class="kv-grid">${approval.summary
          .map(
            (entry) =>
              `<div class="kv-item"><dt>${escapeHtml(entry.label)}</dt><dd class="mono">${escapeHtml(entry.value)}</dd></div>`,
          )
          .join('')}</dl>`
      : '';

  const contextHtml =
    approval.context !== null
      ? `<h4 class="section-heading">Reviewer Context (Unbound Metadata)</h4>
         <pre class="code-block">${escapeHtml(JSON.stringify(approval.context, null, 2))}</pre>`
      : '';

  const executionHtml = execution
    ? `<h4 class="section-heading">Linked Execution</h4>
       <dl class="kv-grid">
         <div class="kv-item"><dt>Execution ID</dt><dd class="mono">${escapeHtml(execution.id)}</dd></div>
         <div class="kv-item"><dt>Status</dt><dd>${badgeHtml(execution.status, execution.status)}</dd></div>
         <div class="kv-item"><dt>Provider</dt><dd class="mono">${escapeHtml(execution.providerName)}</dd></div>
         <div class="kv-item"><dt>Idempotency Key</dt><dd class="mono">${escapeHtml(execution.providerIdempotencyKey)}</dd></div>
         <div class="kv-item"><dt>Provider Reference</dt><dd class="mono">${escapeHtml(execution.providerReference || '—')}</dd></div>
         <div class="kv-item"><dt>Attempts</dt><dd>${escapeHtml(execution.attemptCount)} / ${escapeHtml(execution.maxAttempts)}</dd></div>
       </dl>
       ${
         attempts && attempts.length > 0
           ? `<ul class="timeline">${attempts
               .map(
                 (att) => `<li class="timeline-item">
                   <strong>Attempt #${escapeHtml(att.attemptNumber)}</strong> ${badgeHtml(att.outcome, att.outcome)}
                   <div class="mono">Worker: ${escapeHtml(att.workerId)} | Started: ${escapeHtml(formatTime(att.startedAt))}</div>
                   ${att.errorMessage ? `<div>Error (${escapeHtml(att.errorCode || 'unknown')}): ${escapeHtml(att.errorMessage)}</div>` : ''}
                 </li>`,
               )
               .join('')}</ul>`
           : ''
       }`
    : '';

  const auditHtml =
    audit && audit.length > 0
      ? `<h4 class="section-heading">Audit Trail</h4>
         <ul class="timeline">${audit
           .map(
             (ev) => `<li class="timeline-item">
               <strong>${escapeHtml(ev.eventType)}</strong> by <span class="mono">${escapeHtml(ev.actorId)}</span> (${escapeHtml(ev.actorRole)})
               <div class="mono">${escapeHtml(formatTime(ev.occurredAt))}</div>
             </li>`,
           )
           .join('')}</ul>`
      : '';

  els.detailContent.innerHTML = `
    <button type="button" class="btn btn-secondary back-btn" id="mobile-back-btn">Back to list</button>
    <div class="detail-header">
      <div>
        <h3 class="detail-title">${escapeHtml(approval.tool)}</h3>
        <p class="detail-id">Approval ID: ${escapeHtml(approval.id)}</p>
      </div>
      <div>
        ${badgeHtml(approval.state, approval.state)}
        ${approval.isExpired ? badgeHtml('expired', 'expired') : ''}
      </div>
    </div>

    <dl class="kv-grid">
      <div class="kv-item"><dt>Tenant</dt><dd class="mono">${escapeHtml(approval.tenant)}</dd></div>
      <div class="kv-item"><dt>Requester</dt><dd class="mono">${escapeHtml(approval.actor)}</dd></div>
      <div class="kv-item"><dt>Created</dt><dd>${escapeHtml(formatTime(approval.createdAt))}</dd></div>
      <div class="kv-item"><dt>Expires</dt><dd>${escapeHtml(formatTime(approval.expiresAt))}</dd></div>
      <div class="kv-item"><dt>Approved By</dt><dd class="mono">${escapeHtml(approval.approvedBy || '—')}</dd></div>
      <div class="kv-item"><dt>Rejected By</dt><dd class="mono">${escapeHtml(approval.rejectedBy || '—')}</dd></div>
      <div class="kv-item"><dt>Business Key</dt><dd class="mono">${escapeHtml(approval.businessKey || '—')}</dd></div>
      <div class="kv-item"><dt>SHA-256 Digest</dt><dd class="mono">${escapeHtml(approval.digest.slice(0, 20))}...</dd></div>
    </dl>

    ${approval.rejectionReason ? `<div class="alert alert-warn">Rejection reason: ${escapeHtml(approval.rejectionReason)}</div>` : ''}
    ${summaryHtml}

    <h4 class="section-heading">Bound Canonical Action Snapshot</h4>
    <pre class="code-block">${escapeHtml(JSON.stringify(approval.arguments, null, 2))}</pre>

    ${contextHtml}

    <div class="action-bar">
      <button type="button" class="btn btn-primary" id="approve-btn" ${canApprove ? '' : 'disabled'}>Approve</button>
      <button type="button" class="btn btn-danger" id="toggle-reject-btn" ${canReject ? '' : 'disabled'}>Reject</button>
      <button type="button" class="btn btn-secondary" id="revoke-btn" ${canRevoke ? '' : 'disabled'}>Revoke</button>
      ${isSelf && approval.state === 'pending' ? '<span class="muted">Requesters cannot approve their own actions.</span>' : ''}
    </div>

    <form id="reject-form" class="subform" hidden>
      <div class="field">
        <label for="reject-reason-input">Rejection reason (optional)</label>
        <textarea id="reject-reason-input" maxlength="1024" placeholder="State why this action is rejected"></textarea>
      </div>
      <div class="actions-row">
        <button type="submit" class="btn btn-danger" id="confirm-reject-btn">Confirm rejection</button>
        <button type="button" class="btn btn-secondary" id="cancel-reject-btn">Cancel</button>
      </div>
    </form>

    ${executionHtml}
    ${auditHtml}
  `;

  document.getElementById('mobile-back-btn')?.addEventListener('click', () => {
    els.splitLayout.classList.remove('mobile-detail-open');
  });

  document.getElementById('approve-btn')?.addEventListener('click', async () => {
    clearBanner();
    try {
      await api(`/v1/approvals/${encodeURIComponent(approval.id)}/approve`, { method: 'POST', body: '{}' });
      showBanner('ok', `Approval ${approval.id.slice(0, 8)} approved.`);
      await loadList(false);
      await selectRecord(approval.id);
    } catch (error) {
      showBanner(error.status === 409 ? 'warn' : 'error', error.message);
      await loadList(false);
      await selectRecord(approval.id);
    }
  });

  const rejectForm = document.getElementById('reject-form');
  document.getElementById('toggle-reject-btn')?.addEventListener('click', () => {
    rejectForm.hidden = !rejectForm.hidden;
    if (!rejectForm.hidden) document.getElementById('reject-reason-input')?.focus();
  });
  document.getElementById('cancel-reject-btn')?.addEventListener('click', () => {
    rejectForm.hidden = true;
  });
  rejectForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearBanner();
    const reason = document.getElementById('reject-reason-input').value.trim();
    try {
      await api(`/v1/approvals/${encodeURIComponent(approval.id)}/reject`, {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      });
      showBanner('ok', `Approval ${approval.id.slice(0, 8)} rejected.`);
      await loadList(false);
      await selectRecord(approval.id);
    } catch (error) {
      showBanner(error.status === 409 ? 'warn' : 'error', error.message);
      await loadList(false);
      await selectRecord(approval.id);
    }
  });

  document.getElementById('revoke-btn')?.addEventListener('click', async () => {
    clearBanner();
    try {
      await api(`/v1/approvals/${encodeURIComponent(approval.id)}/revoke`, { method: 'POST', body: '{}' });
      showBanner('ok', `Approval ${approval.id.slice(0, 8)} revoked.`);
      await loadList(false);
      await selectRecord(approval.id);
    } catch (error) {
      showBanner(error.status === 409 ? 'warn' : 'error', error.message);
      await loadList(false);
      await selectRecord(approval.id);
    }
  });
}

function renderExecutionDetail(execution, attempts) {
  const canReconcile =
    hasRole('operator') &&
    (execution.status === 'uncertain' ||
      execution.status === 'failed_permanent' ||
      execution.status === 'failed_retryable');

  let parsedArgs = execution.canonicalArguments;
  try {
    parsedArgs = JSON.stringify(JSON.parse(execution.canonicalArguments), null, 2);
  } catch {
    parsedArgs = execution.canonicalArguments;
  }

  els.detailContent.innerHTML = `
    <button type="button" class="btn btn-secondary back-btn" id="mobile-back-btn">Back to list</button>
    <div class="detail-header">
      <div>
        <h3 class="detail-title">${escapeHtml(execution.tool)}</h3>
        <p class="detail-id">Execution ID: ${escapeHtml(execution.id)}</p>
      </div>
      <div>${badgeHtml(execution.status, execution.status)}</div>
    </div>

    <dl class="kv-grid">
      <div class="kv-item"><dt>Approval ID</dt><dd class="mono">${escapeHtml(execution.approvalId)}</dd></div>
      <div class="kv-item"><dt>Executor</dt><dd class="mono">${escapeHtml(execution.executorId)}</dd></div>
      <div class="kv-item"><dt>Provider</dt><dd class="mono">${escapeHtml(execution.providerName)}</dd></div>
      <div class="kv-item"><dt>Idempotency Key</dt><dd class="mono">${escapeHtml(execution.providerIdempotencyKey)}</dd></div>
      <div class="kv-item"><dt>Provider Reference</dt><dd class="mono">${escapeHtml(execution.providerReference || '—')}</dd></div>
      <div class="kv-item"><dt>Attempts</dt><dd>${escapeHtml(execution.attemptCount)} / ${escapeHtml(execution.maxAttempts)}</dd></div>
      <div class="kv-item"><dt>Created</dt><dd>${escapeHtml(formatTime(execution.createdAt))}</dd></div>
      <div class="kv-item"><dt>Completed</dt><dd>${escapeHtml(formatTime(execution.completedAt))}</dd></div>
    </dl>

    ${
      execution.lastErrorMessage
        ? `<div class="alert alert-error">Last error (${escapeHtml(execution.lastErrorCode || 'error')}): ${escapeHtml(execution.lastErrorMessage)}</div>`
        : ''
    }

    ${
      execution.reconciledBy
        ? `<div class="alert alert-ok">Reconciled by ${escapeHtml(execution.reconciledBy)} at ${escapeHtml(formatTime(execution.reconciledAt))}: ${escapeHtml(execution.reconciliationNote || '')}</div>`
        : ''
    }

    <h4 class="section-heading">Executed Action Snapshot</h4>
    <pre class="code-block">${escapeHtml(parsedArgs)}</pre>

    <h4 class="section-heading">Dispatch Attempts (${escapeHtml(attempts.length)})</h4>
    ${
      attempts.length === 0
        ? '<p class="muted">No dispatch attempts recorded yet.</p>'
        : `<ul class="timeline">${attempts
            .map(
              (att) => `<li class="timeline-item">
                <strong>Attempt #${escapeHtml(att.attemptNumber)}</strong> ${badgeHtml(att.outcome, att.outcome)}
                <div class="mono">Worker: ${escapeHtml(att.workerId)} | Started: ${escapeHtml(formatTime(att.startedAt))} | Finished: ${escapeHtml(formatTime(att.finishedAt))}</div>
                ${att.httpStatus ? `<div class="mono">HTTP ${escapeHtml(att.httpStatus)}</div>` : ''}
                ${att.providerReference ? `<div class="mono">Ref: ${escapeHtml(att.providerReference)}</div>` : ''}
                ${att.errorMessage ? `<div>Error (${escapeHtml(att.errorCode || 'unknown')}): ${escapeHtml(att.errorMessage)}</div>` : ''}
              </li>`,
            )
            .join('')}</ul>`
    }

    ${
      canReconcile
        ? `<form id="reconcile-form" class="subform">
             <h4 class="section-heading mt-0">Operator Reconciliation</h4>
             <p class="muted m-0">
               Consumed approvals are never reset to executable state. Retry dispatches under the original provider idempotency key.
             </p>
             <div class="field">
               <label for="reconcile-action">Action</label>
               <select id="reconcile-action" required>
                 ${execution.status !== 'failed_retryable' ? '<option value="retry_dispatch">Retry dispatch (same idempotency key)</option>' : ''}
                 <option value="mark_succeeded">Mark reconciled succeeded</option>
                 <option value="mark_aborted">Mark reconciled aborted</option>
               </select>
             </div>
             <div class="field" id="reconcile-ref-field" hidden>
               <label for="reconcile-ref">Provider reference</label>
               <input id="reconcile-ref" type="text" maxlength="512" placeholder="e.g. re_123456789" />
             </div>
             <div class="field">
               <label for="reconcile-note">Operator note (required)</label>
               <textarea id="reconcile-note" required maxlength="1024" placeholder="Record evidence from provider dashboard or logs"></textarea>
             </div>
             <div>
               <button type="submit" class="btn btn-primary">Apply reconciliation</button>
             </div>
           </form>`
        : ''
    }
  `;

  document.getElementById('mobile-back-btn')?.addEventListener('click', () => {
    els.splitLayout.classList.remove('mobile-detail-open');
  });

  const actionSelect = document.getElementById('reconcile-action');
  const refField = document.getElementById('reconcile-ref-field');
  const refInput = document.getElementById('reconcile-ref');
  if (actionSelect && refField && refInput) {
    const syncRef = () => {
      const isMarkSucceeded = actionSelect.value === 'mark_succeeded';
      refField.hidden = !isMarkSucceeded;
      refInput.required = isMarkSucceeded;
    };
    syncRef();
    actionSelect.addEventListener('change', syncRef);
  }

  document.getElementById('reconcile-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearBanner();
    const action = document.getElementById('reconcile-action').value;
    const note = document.getElementById('reconcile-note').value.trim();
    const providerReference = document.getElementById('reconcile-ref').value.trim();
    try {
      await api(`/v1/executions/${encodeURIComponent(execution.id)}/reconcile`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          note,
          ...(action === 'mark_succeeded' ? { providerReference } : {}),
        }),
      });
      showBanner('ok', `Execution ${execution.id.slice(0, 8)} reconciled (${action}).`);
      await loadList(false);
      await selectRecord(execution.id);
    } catch (error) {
      showBanner('error', error.message);
    }
  });
}

async function loadList(append) {
  if (!state.principal) return;
  if (state.view === 'audit') {
    await loadAudit(append);
    return;
  }

  els.listLoading.hidden = false;
  if (!append) {
    state.items = [];
    state.nextCursor = null;
    els.recordList.innerHTML = '';
    els.listEmpty.hidden = true;
  }

  try {
    const params = new URLSearchParams();
    params.set('limit', '25');
    if (append && state.nextCursor) params.set('cursor', state.nextCursor);

    if (state.view === 'executions') {
      if (els.filterExecStatus.value) params.set('status', els.filterExecStatus.value);
      if (els.filterUnresolved.checked) params.set('unresolvedOnly', 'true');
      const data = await api(`/v1/executions?${params.toString()}`);
      state.items = append ? state.items.concat(data.items) : data.items;
      state.nextCursor = data.nextCursor;
    } else {
      const effectiveState = state.view === 'pending' ? 'pending' : els.filterState.value;
      if (effectiveState) params.set('state', effectiveState);
      if (els.filterTool.value) params.set('tool', els.filterTool.value);
      if (els.filterActor.value.trim()) params.set('actor', els.filterActor.value.trim());
      const data = await api(`/v1/approvals?${params.toString()}`);
      state.items = append ? state.items.concat(data.items) : data.items;
      state.nextCursor = data.nextCursor;
    }
    renderRecordList();
  } catch (error) {
    showBanner('error', error.message);
  } finally {
    els.listLoading.hidden = true;
  }
}

async function loadAudit(append) {
  els.auditLoading.hidden = false;
  if (!append) {
    state.auditItems = [];
    state.auditCursor = null;
    els.auditTbody.innerHTML = '';
    els.auditEmpty.hidden = true;
    els.auditTable.hidden = true;
  }
  try {
    const params = new URLSearchParams({ limit: '50' });
    if (append && state.auditCursor) params.set('cursor', state.auditCursor);
    const data = await api(`/v1/audit?${params.toString()}`);
    state.auditItems = append ? state.auditItems.concat(data.items) : data.items;
    state.auditCursor = data.nextCursor;
    if (state.auditItems.length === 0) {
      els.auditEmpty.hidden = false;
      els.auditTable.hidden = true;
    } else {
      els.auditEmpty.hidden = true;
      els.auditTable.hidden = false;
      els.auditTbody.innerHTML = state.auditItems
        .map(
          (ev) => `<tr>
            <td class="mono">${escapeHtml(formatTime(ev.occurredAt))}</td>
            <td class="mono">${escapeHtml(ev.eventType)}</td>
            <td class="mono">${escapeHtml(ev.actorId)} (${escapeHtml(ev.actorRole)})</td>
            <td class="mono">${escapeHtml(ev.approvalId || '—')}${ev.executionId ? `<br/>${escapeHtml(ev.executionId)}` : ''}</td>
            <td class="mono">${escapeHtml(ev.detailsJson)}</td>
          </tr>`,
        )
        .join('');
    }
    els.auditLoadMoreBtn.hidden = !state.auditCursor;
  } catch (error) {
    showBanner('error', error.message);
  } finally {
    els.auditLoading.hidden = true;
  }
}

function setView(view) {
  state.view = view;
  state.selectedId = null;
  els.splitLayout.classList.remove('mobile-detail-open');
  els.detailEmpty.hidden = false;
  els.detailContent.hidden = true;
  clearBanner();

  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.setAttribute('aria-pressed', btn.dataset.view === view ? 'true' : 'false');
  }

  const isAudit = view === 'audit';
  els.splitLayout.hidden = isAudit;
  els.auditPane.hidden = !isAudit;
  els.filterToolbar.hidden = isAudit;
  els.approvalFilters.hidden = view === 'executions';
  els.executionFilters.hidden = view !== 'executions';
  els.filterState.disabled = view === 'pending';
  if (view === 'pending') els.filterState.value = 'pending';
  if (view === 'approvals' && els.filterState.value === 'pending') els.filterState.value = '';

  void loadList(false);
}

async function bootstrapSession() {
  try {
    const me = await api('/v1/me');
    state.principal = me.principal;
    const toolsData = await api('/v1/tools');
    state.tools = toolsData.tools || [];
    renderPrincipal();
    renderToolsFilter();
    setView('pending');
  } catch {
    state.principal = null;
    renderPrincipal();
  }
}

els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  els.authError.hidden = true;
  els.signInBtn.disabled = true;
  try {
    const token = els.tokenInput.value.trim();
    const res = await api('/v1/auth/session', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    els.tokenInput.value = '';
    state.principal = res.principal;
    const toolsData = await api('/v1/tools');
    state.tools = toolsData.tools || [];
    renderPrincipal();
    renderToolsFilter();
    setView('pending');
    announce('Signed in to ApprovalKit');
  } catch (error) {
    els.authError.textContent = error.message;
    els.authError.hidden = false;
  } finally {
    els.signInBtn.disabled = false;
  }
});

els.signOutBtn.addEventListener('click', async () => {
  try {
    await api('/v1/auth/logout', { method: 'POST', body: '{}' });
  } finally {
    state.principal = null;
    state.items = [];
    state.selectedId = null;
    renderPrincipal();
    announce('Signed out');
  }
});

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => setView(btn.dataset.view));
}

els.refreshBtn.addEventListener('click', () => void loadList(false));
els.filterState.addEventListener('change', () => void loadList(false));
els.filterTool.addEventListener('change', () => void loadList(false));
els.filterActor.addEventListener('change', () => void loadList(false));
els.filterExecStatus.addEventListener('change', () => void loadList(false));
els.filterUnresolved.addEventListener('change', () => void loadList(false));
els.loadMoreBtn.addEventListener('click', () => void loadList(true));
els.auditLoadMoreBtn.addEventListener('click', () => void loadAudit(true));

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && els.splitLayout.classList.contains('mobile-detail-open')) {
    els.splitLayout.classList.remove('mobile-detail-open');
  }
});

void bootstrapSession();
