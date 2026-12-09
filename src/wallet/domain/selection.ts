import type { GraphQLResolveInfo } from 'graphql';
import {
  DirectiveNode,
  FieldNode,
  FragmentDefinitionNode,
  Kind,
  SelectionSetNode,
  ValueNode,
} from 'graphql';
import { PageRequest, parsePageRequest, pageKey } from './pagination.js';

/**
 * What the caller actually asked for, extracted from the GraphQL selection set.
 *
 * WHY THIS EXISTS
 *
 * The template loaded every transaction for every account on every query. That
 * is the design this loader replaces: a caller that asks for
 * `user { name }` must not cause the server to read seventy transaction rows,
 * and a caller that asks for balances must not cause it to read history at all.
 *
 * Instead of guessing, the root resolver reads the selection set and loads
 * exactly the relations that are reachable from it.
 *
 * WHICH NODES ARE THE CALLER'S ASK
 *
 * `info.fieldNodes`, not a search of the operation for the first matching root
 * field. GraphQL merges every occurrence of the same response key before
 * execution, and `fieldNodes` is that merged list: two `user(name: "Alice")`
 * selections at the root, or one written directly plus one via a fragment
 * spread, both arrive as nodes belonging to this single resolver call. Taking
 * only the first one silently dropped every field the second one asked for.
 *
 * WHAT IT HANDLES
 *
 *   - repeated root fields  `user { name } user { accounts { … } }` is one call
 *                           whose selections are the union of both
 *   - aliases            `accounts` and `wallet: accounts` are separate aliases
 *                        and are materialised separately, because they may carry
 *                        different pagination arguments for `transactions`
 *   - fragment spreads  `...AccountFields`, resolved against info.fragments
 *   - inline fragments  `... on Account { balance }`
 *   - directives        `@skip(if:)` and `@include(if:)`, including variable
 *                        references, so a skipped branch is not loaded
 *   - nested aliases    two aliases of `transactions` with different `limit`
 *                        each get their own page
 */

export interface HistorySelection {
  /** Alias or field name this selection was reached by. */
  key: string;
  page: PageRequest;
}

export interface AccountSelection {
  /** Alias or field name of the `accounts` field. */
  key: string;
  /** True when at least one scalar field of Account is selected. */
  wantsAny: boolean;
  /** One entry per alias of `transactions`; empty when history was not asked for. */
  histories: HistorySelection[];
}

export interface UserSelection {
  wantsAccounts: boolean;
  accounts: AccountSelection[];
  wantsMonthlyStats: boolean;
  /** Distinct pages that must be preloaded, deduplicated across every alias. */
  distinctPages: PageRequest[];
}

/** Field name of a node, honouring its alias. */
function responseKey(node: FieldNode): string {
  return node.alias?.value ?? node.name.value;
}

function directiveValue(
  node: ValueNode,
  variables: Record<string, unknown>,
): unknown {
  switch (node.kind) {
    case Kind.VARIABLE:
      return variables[node.name.value];
    case Kind.BOOLEAN:
      return node.value;
    case Kind.NULL:
      return null;
    case Kind.INT:
      return Number.parseInt(node.value, 10);
    case Kind.FLOAT:
      return Number.parseFloat(node.value);
    case Kind.STRING:
      return node.value;
    default:
      return undefined;
  }
}

/** Resolve @skip / @include against the request variables. */
function isIncluded(
  directives: readonly DirectiveNode[] | undefined,
  variables: Record<string, unknown>,
): boolean {
  for (const directive of directives ?? []) {
    const name = directive.name.value;
    if (name !== 'skip' && name !== 'include') {
      continue;
    }
    const arg = directive.arguments?.find((a) => a.name.value === 'if');
    if (!arg) {
      continue;
    }
    const value = directiveValue(arg.value, variables);
    if (name === 'skip' && value === true) {
      return false;
    }
    if (name === 'include' && value === false) {
      return false;
    }
  }
  return true;
}

/**
 * Flatten a selection set into the field nodes it contains, expanding fragment
 * spreads and inline fragments and dropping anything excluded by a directive.
 */
function flatten(
  selectionSet: SelectionSetNode | undefined,
  fragments: Record<string, FragmentDefinitionNode>,
  variables: Record<string, unknown>,
  seenFragments = new Set<string>(),
): FieldNode[] {
  if (!selectionSet) {
    return [];
  }
  const out: FieldNode[] = [];

  for (const selection of selectionSet.selections) {
    if (!isIncluded(selection.directives, variables)) {
      continue;
    }

    if (selection.kind === Kind.FIELD) {
      out.push(selection);
      continue;
    }

    if (selection.kind === Kind.INLINE_FRAGMENT) {
      out.push(
        ...flatten(selection.selectionSet, fragments, variables, seenFragments),
      );
      continue;
    }

    // Named fragment spread. The `seenFragments` guard prevents a cycle
    // (which validation would reject anyway) from looping forever.
    const name = selection.name.value;
    if (seenFragments.has(name)) {
      continue;
    }
    const fragment = fragments[name];
    if (!fragment) {
      continue;
    }
    seenFragments.add(name);
    out.push(
      ...flatten(fragment.selectionSet, fragments, variables, seenFragments),
    );
    seenFragments.delete(name);
  }

  return out;
}

/** Read the integer arguments of a `transactions` field. */
function historyPage(
  node: FieldNode,
  variables: Record<string, unknown>,
): PageRequest {
  const raw: Record<string, unknown> = {};
  for (const arg of node.arguments ?? []) {
    raw[arg.name.value] = directiveValue(arg.value, variables);
  }
  return parsePageRequest(raw.limit, raw.offset);
}

/** The one account selection carrying this alias, creating it if needed. */
function accountSelectionFor(
  accounts: AccountSelection[],
  key: string,
): AccountSelection {
  const existing = accounts.find((entry) => entry.key === key);
  if (existing) {
    return existing;
  }
  const created: AccountSelection = { key, wantsAny: false, histories: [] };
  accounts.push(created);
  return created;
}

/**
 * Analyse the selection set of a `user` query.
 *
 * Every node in `info.fieldNodes` belongs to this resolver call, so their
 * selection sets are concatenated. GraphQL has already merged the response
 * keys; this function merges what the merged nodes ask for.
 */
export function analyseUserSelection(info: GraphQLResolveInfo): UserSelection {
  const variables = info.variableValues as Record<string, unknown>;
  const fragments = info.fragments as Record<string, FragmentDefinitionNode>;

  const userFields: FieldNode[] = [];
  for (const node of info.fieldNodes) {
    userFields.push(...flatten(node.selectionSet, fragments, variables));
  }

  const accounts: AccountSelection[] = [];
  let wantsMonthlyStats = false;

  for (const field of userFields) {
    const name = field.name.value;
    if (name === 'accounts') {
      const selection = accountSelectionFor(accounts, responseKey(field));
      const accountFields = flatten(field.selectionSet, fragments, variables);

      for (const accountField of accountFields) {
        if (accountField.name.value === 'transactions') {
          const key = responseKey(accountField);
          const page = historyPage(accountField, variables);
          // The same alias can be reached twice (once per merged root node).
          // Keep one entry per alias, and let the later node supply the page if
          // the earlier one came through a fragment without arguments.
          const duplicate = selection.histories.find(
            (history) =>
              history.key === key && pageKey(history.page) === pageKey(page),
          );
          if (!duplicate) {
            selection.histories.push({ key, page });
          }
        } else {
          selection.wantsAny = true;
        }
      }
      selection.wantsAny = selection.wantsAny || selection.histories.length > 0;
      continue;
    }
    if (name === 'monthlyStats') {
      wantsMonthlyStats = true;
    }
  }

  // Deduplicate pages so two aliases asking for the same window cost one query.
  const pages = new Map<string, PageRequest>();
  for (const account of accounts) {
    for (const history of account.histories) {
      pages.set(pageKey(history.page), history.page);
    }
  }

  return {
    wantsAccounts: accounts.length > 0,
    accounts,
    wantsMonthlyStats,
    distinctPages: [...pages.values()],
  };
}
