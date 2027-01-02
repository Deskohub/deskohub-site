import ts from "typescript";

/** Whether `condition` asks Effect's `Option` about the remote backend. */
const asksForRemote = (condition: ts.Expression, member: string) =>
  ts.isCallExpression(condition) &&
  condition.getText() === `Option.${member}(remote)`;

/** Whether `condition` compares a transport with the one that runs here. */
const comparesTransport = (
  condition: ts.Expression,
  operator: ts.SyntaxKind
): boolean =>
  ts.isBinaryExpression(condition) &&
  condition.operatorToken.kind === operator &&
  /(?:^|\.)transport$/.test(condition.left.getText()) &&
  ts.isStringLiteral(condition.right) &&
  condition.right.text === "local";

/** Whether `condition` holds only when this deployment does the work. */
const meansHere = (condition: ts.Expression): boolean =>
  comparesTransport(condition, ts.SyntaxKind.EqualsEqualsEqualsToken) ||
  asksForRemote(condition, "isNone") ||
  (ts.isBinaryExpression(condition) &&
    condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
    (meansHere(condition.left) || meansHere(condition.right)));

/** Whether `condition` fails only when this deployment does the work. */
const meansElsewhere = (condition: ts.Expression): boolean =>
  comparesTransport(condition, ts.SyntaxKind.ExclamationEqualsEqualsToken) ||
  asksForRemote(condition, "isSome") ||
  (ts.isBinaryExpression(condition) &&
    condition.operatorToken.kind === ts.SyntaxKind.BarBarToken &&
    (meansElsewhere(condition.left) || meansElsewhere(condition.right)));

const alwaysReturns = (statement: ts.Statement): boolean =>
  ts.isReturnStatement(statement) ||
  (ts.isBlock(statement) &&
    statement.statements.some((inner) => ts.isReturnStatement(inner)));

/** The argument each transport wrapper runs only when the work stays here. */
const localArguments: Readonly<Record<string, number>> = {
  administrationTransportLayer: 0,
  availabilityViaTransport: 0,
  routeAdminApi: 1,
  routeAgentTools: 1,
  routeBetterAuth: 1,
  routeCustomerApi: 1,
  routeWebMcp: 1,
  withAdministrationTransport: 1,
  withMobileTransport: 0,
};

/** Whether `node` stands where the work stays on this deployment. */
const isInLocalBranch = (node: ts.Node): boolean => {
  const { parent } = node;
  if (ts.isIfStatement(parent)) {
    return (
      (parent.thenStatement === node && meansHere(parent.expression)) ||
      (parent.elseStatement === node && meansElsewhere(parent.expression))
    );
  }
  if (ts.isConditionalExpression(parent)) {
    return (
      (parent.whenTrue === node && meansHere(parent.condition)) ||
      (parent.whenFalse === node && meansElsewhere(parent.condition))
    );
  }
  if (ts.isBlock(parent)) {
    return parent.statements.some(
      (statement) =>
        statement.end <= node.pos &&
        ts.isIfStatement(statement) &&
        meansElsewhere(statement.expression) &&
        alwaysReturns(statement.thenStatement)
    );
  }
  return (
    ts.isCallExpression(parent) &&
    ts.isIdentifier(parent.expression) &&
    Object.hasOwn(localArguments, parent.expression.text) &&
    parent.arguments[localArguments[parent.expression.text] ?? -1] === node
  );
};

/** Whether `scope` uses what `name` names, and only in a local branch. */
const isUsedOnlyInLocalBranches = (name: ts.BindingName, scope: ts.Node) => {
  if (!ts.isIdentifier(name)) return false;
  const uses: boolean[] = [];
  const visit = (node: ts.Node, isLocal: boolean): void => {
    if (node === name || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && node.text === name.text) uses.push(isLocal);
    ts.forEachChild(node, (child) =>
      visit(child, isLocal || isInLocalBranch(child))
    );
  };
  visit(scope, false);
  return uses.length > 0 && uses.every((isLocal) => isLocal);
};

/**
 * Whether production never runs `node`: it runs only where the transport is
 * `local`, and production startup refuses any transport but `rpc`. That also
 * covers what a function prepares, or takes by default, for that code alone.
 * Code in a form not known here counts as running, so a new form shows up as
 * an unlisted setting rather than hiding one.
 */
export const isPreviewOnly = (node: ts.Node): boolean => {
  const { parent } = node;
  if (!parent) return false;
  if (ts.isVariableDeclaration(node)) {
    const scope = parent.parent.parent;
    return ts.isBlock(scope) && isUsedOnlyInLocalBranches(node.name, scope);
  }
  if (ts.isParameter(parent)) {
    return (
      parent.initializer === node &&
      isUsedOnlyInLocalBranches(parent.name, parent.parent)
    );
  }
  return isInLocalBranch(node);
};
