import { db, json, body, currentUser, fail } from '@/lib/api.mjs';
import {
  Input, parse, projects, grantRole, revokeRole, createDraft, createAndSubmitDraft, readDraft, editDraft, reextractDraft,
  submitDraft, decideDraft, pending, factQuery, openOldDocs, myDrafts, lookupReceipt,
  requestPrepayUndo, pendingPrepayUndo, decidePrepayUndo,
  registerPayment, requestAdjustment, decideAdjustment, requestAndApprove,
  pendingAdjustments, prepaySources, counterpartyBalances, ledgerDetail, recentDuplicate,
} from '@/lib/v2.mjs';
import {
  adminCreateProject, adminCreateAccount, adminLinkAccount,
  adminCreateUser, adminResetPassword, adminListUsers, listAuditLogs,
} from '@/lib/v2-admin.mjs';
import { abilityOf } from '@/lib/v2-policy.mjs';
import { detectAdjustmentDirection, extractCandidate, refineRecordCandidate } from '@/lib/v2-extract.mjs';
import { modelRecord } from '@/lib/v2-llm-record.mjs';
import { projectVocabulary } from '@/lib/v2-llm-query.mjs';
import { shadowCompare } from '@/lib/v2-shadow.mjs';
import { queryText, queryConfirm } from '@/lib/v2-query.mjs';
import { v2Invoices, v2SaveInvoice } from '@/lib/v2-invoice.mjs';
import { getImportBatch, editImportRow, commitImport, rollbackImport } from '@/lib/v2-excel-import.mjs';

import { readModelConfig, saveModelConfig, testModelConfig } from '@/lib/v2-model-config.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  const d = db();
  const url = new URL(req.url);
  try {
    const resource = url.searchParams.get('resource');
    if (resource === 'modelConfig') return json(readModelConfig(d, user), 200, { 'cache-control': 'no-store' });
    if (resource === 'importBatch') return json(getImportBatch(d, user, {
      projectId: Number(url.searchParams.get('projectId')), batchId: Number(url.searchParams.get('batchId')),
    }));
    if (resource === 'ledgerDetail') return json(ledgerDetail(d, user, {
      projectId: Number(url.searchParams.get('projectId')), businessNo: url.searchParams.get('businessNo'),
    }));
    if (resource === 'recentDuplicate') return json(recentDuplicate(d, user, Number(url.searchParams.get('id'))));
    if (resource === 'projects') return json({ projects: projects(d, user) });
    if (resource === 'draft') return json(readDraft(d, user, { draftId: Number(url.searchParams.get('id')) }));
    if (resource === 'myDrafts') return json({ drafts: myDrafts(d, user, Number(url.searchParams.get('projectId'))) });
    if (resource === 'pending') return json({ drafts: pending(d, user, { projectId: Number(url.searchParams.get('projectId')) }) });
    if (resource === 'prepayUndoPending') return json({ requests: pendingPrepayUndo(d, user, Number(url.searchParams.get('projectId'))) });
    if (resource === 'adjustments') return json({ adjustments: pendingAdjustments(d, user, Number(url.searchParams.get('projectId'))) });
    if (resource === 'openCounterpartyLots') {
      const { projectId, lots } = counterpartyBalances(d, user, Number(url.searchParams.get('projectId')));
      return json({ projectId, lots: lots.filter((lot) => lot.outstandingCent > 0) });
    }
    if (resource === 'counterpartyBalances') return json(counterpartyBalances(d, user, Number(url.searchParams.get('projectId'))));
    if (resource === 'prepaySources') return json(prepaySources(d, user, Number(url.searchParams.get('projectId'))));
    if (resource === 'receipt') return json(lookupReceipt(d, user, { requestKey: url.searchParams.get('requestKey') }));
    if (resource === 'invoices') return json(v2Invoices(d, user, Number(url.searchParams.get('projectId'))));
    if (resource === 'users') return json(adminListUsers(d, user));
    if (resource === 'audit') {
      return json(listAuditLogs(d, user, Number(url.searchParams.get('projectId')), {
        selfApprovedOnly: url.searchParams.get('selfApprovedOnly') === '1',
      }));
    }
    return json({ error: 'BAD_ACTION' }, 400);
  } catch (e) {
    return fail(e, req, user, 'v2:get');
  }
}

export async function POST(req) {
  const user = currentUser(req);
  if (!user) return json({ error: 'UNAUTHORIZED' }, 401);
  const d = db();
  const b = await body(req);
  try {
    switch (b.action) {
      case 'saveModelConfig': return json(await saveModelConfig(d, user, b.input), 200, { 'cache-control': 'no-store' });
      case 'testModelConfig': return json(await testModelConfig(d, user), 200, { 'cache-control': 'no-store' });
      case 'editImportRow': return json(editImportRow(d, user, b.input));
      case 'commitImport': return json(commitImport(d, user, b.input));
      case 'rollbackImport': return json(rollbackImport(d, user, b.input));
      case 'createProject': return json(adminCreateProject(d, user, b.input), 201);
      case 'createAccount': return json(adminCreateAccount(d, user, b.input), 201);
      case 'linkAccount': return json(adminLinkAccount(d, user, b.input));
      case 'createUser': return json(adminCreateUser(d, user, b.input), 201);
      case 'resetPassword': return json(adminResetPassword(d, user, b.input));
      case 'listUsers': return json(adminListUsers(d, user));
      case 'grant': return json(grantRole(d, user, b.input));
      case 'revoke': return json(revokeRole(d, user, b.input));
      case 'createAndSubmit': return json(createAndSubmitDraft(d, user, b.input), 201);
      case 'create': return json(createDraft(d, user, b.input), 201);
      case 'edit': return json(editDraft(d, user, b.input));
      case 'reextract': return json(reextractDraft(d, user, b.input));
      case 'submit': return json(submitDraft(d, user, b.input));
      case 'decide': return json(decideDraft(d, user, b.input));
      case 'query': return json(factQuery(d, user, b.input));
      case 'queryText': return json(await queryText(d, user, b.input));
      case 'queryConfirm': return json(queryConfirm(d, user, b.input));
      case 'openOldDocs': return json(openOldDocs(d, user, b.input));
      case 'requestPrepayUndo': return json(requestPrepayUndo(d, user, b.input), 201);
      case 'decidePrepayUndo': return json(decidePrepayUndo(d, user, b.input));
      case 'registerPayment': return json(registerPayment(d, user, b.input), 201);
      case 'requestAdjustment': return json(requestAdjustment(d, user, b.input), 201);
      case 'decideAdjustment': return json(decideAdjustment(d, user, b.input));
      case 'requestAndApprove': return json(requestAndApprove(d, user, b.input));
      case 'saveInvoice': return json(v2SaveInvoice(d, user, b.input));
      case 'extract': {
        const input = parse(Input.extract, b.input);
        const { projectId, text } = input;
        const ctx = input.ctxToken ? { ctxToken: input.ctxToken } : {};
        const denied = () => Object.assign(new Error('DENIED'), { code: 'DENIED', projectId });
        const { ability, role } = abilityOf(d, user, projectId);
        if (!role) throw denied();
        const today = input.today ?? new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        const authorized = projects(d, user);
        const active = authorized.find((project) => project.id === projectId);
        if (!active) throw denied();
        const named = authorized.filter((project) => text.includes(project.name)).sort((a, b) => b.name.length - a.name.length)[0];
        if (named && named.id !== projectId) {
          return json({ ...ctx, sourceText: text, parseSource: 'l0_rule', projectSwitchHint: { id: named.id, name: named.name },
            question: { field: 'projectId', text: `是否切换到「${named.name}」？` } });
        }
        const direction = detectAdjustmentDirection(text);
        const adjustment = (value, source, current, fallbackReason) => json({
          fallbackReason,
          ...ctx, sourceText: text, parseSource: source,
          ...(current.can('request', 'Adjustment') ? {
            adjustment: value, notice: source === 'l0_fallback'
              ? '已使用基础规则，请核对补填。' : '已切换到资金登记，请核对金额、日期、账户和关联单据。',
          } : { permissionBlocked: true, permissionMessage: '资金收款、预付及往来登记仅限财务、老板或超管操作。' }),
        });
        if (direction && !ability.can('request', 'Adjustment')) return adjustment(direction, 'l0_rule', ability);
        if (!ability.can('create', 'Draft') && !ability.can('request', 'Adjustment')) throw denied();
        const extracted = extractCandidate(text, projectId, today);
        const complex = /(?:借给|押金|预付款|报销|备用金|代付|部位|施工于|台班|结算单价|签收|打包|一口价)/u.test(text);
        const model = direction || extracted.unassigned.length || complex
          || (extracted.question && !extracted.priceConflicts?.length && !['zeroMemo', 'ambiguous'].includes(extracted.question.reason))
          ? await modelRecord(d, user, { ...input, today, categoryNames: active.categories, itemNames: projectVocabulary(d, user, projectId) }, extracted)
          : null;
        const current = abilityOf(d, user, projectId);
        if (!current.role) throw denied();
        const source = model?.fallback ? 'l0_fallback' : model ? 'l1_model' : 'l0_rule';
        if (direction) {
          const resolved = model?.adjustment?.kind === direction.kind ? model.adjustment : null;
          return adjustment({ ...resolved, ...direction }, resolved ? source : model?.fallback ? 'l0_fallback' : 'l0_rule', current.ability, model?.fallbackReason);
        }
        if (model?.adjustment) return adjustment(model.adjustment, source, current.ability);
        if (!current.ability.can('create', 'Draft')) throw denied();
        if (model?.candidate && !extracted.priceConflicts?.length) {
          return json({ ...refineRecordCandidate(model, text), ...ctx, sourceText: text, parseSource: source });
        }
        return json({ ...extracted, ...ctx, parseSource: model?.fallback ? 'l0_fallback' : 'l0_rule', fallbackReason: model?.fallbackReason,
          ...(model?.fallback ? { notice: '已使用基础规则，请核对补填。' } : {}) });
      }
      case 'shadow': {
        const input = parse(Input.extract, b.input);
        const { ability } = abilityOf(d, user, input.projectId);
        if (!ability.can('create', 'Draft')) {
          throw Object.assign(new Error('DENIED'), { code: 'DENIED', projectId: input.projectId });
        }
        return json(shadowCompare(d, { ...input, today: input.today ?? new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }) }));
      }
      default: return json({ error: 'BAD_ACTION' }, 400);
    }
  } catch (e) {
    if (b?.action === 'testModelConfig' && e.diagnostic) {
      return json(e.diagnostic, 200, { 'cache-control': 'no-store' });
    }
    if (['saveModelConfig', 'testModelConfig'].includes(b?.action)) {
      const allowed = ['BAD_INPUT', 'DENIED', 'KEY_CONFLICT', 'VERSION', 'INVALID_ENDPOINT',
        'KEY_REQUIRED_ON_ENDPOINT_CHANGE', 'MODEL_KEY_REQUIRED', 'MODEL_KEY_READ_ONLY',
        'MODEL_SECRET_PATH', 'MODEL_TEST_FAILED', 'MODEL_TEST_TIMEOUT'];
      const code = allowed.includes(e.code) ? e.code : 'INTERNAL';
      return fail(Object.assign(new Error(code), { code }), req, user, 'v2:modelConfig');
    }
    const pid = Number(b?.input?.projectId ?? b?.input?.candidate?.projectId);
    return fail(e, req, user, `v2:${b.action || 'unknown'}`, {
      projectId: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    });
  }
}
