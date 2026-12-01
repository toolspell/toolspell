# Web UI

Rules for building the web client, and for reviewing it. Review bots read this page too:
CodeRabbit through [`.coderabbit.config.ts`](../../.coderabbit.config.ts), and Macroscope's
[UI Consistency](../../.macroscope/check-run-agents/ui-consistency.md) check cites the
`## Primitives`, `## Styles`, `## Motion`, and `## In review` headings by name, so renaming one
means updating the check.

## Primitives

Controls come from [`components/ui`](../../apps/web/src/components/ui): shadcn components on Base
UI. Add one with the shadcn CLI from `apps/web` (`npx shadcn@latest add <name>`); the generated file
is ours to edit afterwards. Each export owns its look. Pick a `variant` or `size`; do not restyle one
with `className`. If none fits and the look is a generic concept, add a variant to the component.
A look that belongs to one feature stays in that feature's component. Layout classes (width, flex,
margin, position) belong on the parent. The shadcn lint rules (`no-restyle`, `no-raw-colors`,
`no-arbitrary-values`, `require-static-classes`, `no-unknown-classes`) enforce this outside
`components/ui`.

Don't style a raw `<button>`, `<input>`, `<select>`, or `<textarea>`, or a `<div>` or `<span>`, to
look like a control a primitive provides. Raw elements are right when the element isn't that
control: semantic rows, tabs, resize handles, swatches, editor surfaces, or anything whose behavior
or geometry differs by design.

## Styles

Style with Tailwind classes and the theme tokens (`bg-muted`, `text-muted-foreground`,
`text-destructive`) in the component that renders the element. Global CSS, in
[`styles.css`](../../apps/web/src/styles.css) or any other `.css` file, is only for what classes
can't express: theme variables, generated markup, and browser or Electron integration. No
`style={{ ... }}` or inline `<style>` block for static values a class covers; values computed at
runtime are fine.

## Themes

Themes are registered in [`theme.ts`](../../apps/web/src/theme.ts) with an id, label,
appearance, and chrome color, and a new one shows up in Settings without touching components.
Their tokens live in `styles.css`: light's in `:root`, dark's in `.dark`, and any other theme's in
a `:root[data-theme="<id>"]` block that overrides its appearance's base. A new token goes in both
`:root` and `.dark`, as the status tokens (`success`, `warning`, `info`, `destructive`) do.
Components use tokens and the `dark:` variant only, never a theme id.

The inline script in [`index.html`](../../apps/web/index.html) applies the stored theme before the
first paint. It keeps its own copy of each theme's appearance and chrome color, and
[`theme.test.ts`](../../apps/web/src/theme.test.ts) fails when that copy and the registry disagree.
The Content-Security-Policy, served by the server and by the desktop app's scheme
([`webClientHeaders.ts`](../../packages/shared/src/webClientHeaders.ts)), allows an inline script
only by the hash of what `index.html` ships, so editing the script needs no other change.

The theme preference is a device preference: per browser, not per server. Device preferences are
entries in [`preferences.ts`](../../packages/client-runtime/src/state/preferences.ts), each its own
storage key with a schema and a default, so a value that no longer decodes resets only itself.
Another tab's change reaches them through the platform's storage changes, so open tabs agree.
Read them through their atoms, never from `localStorage` directly.

## State

Views read atoms from [`client-runtime`](../../packages/client-runtime/src/state/atoms.ts) with
`useAtomValue`. A refreshing atom keeps its last value, so a reconnect does not flash a loading
state. Local, ephemeral UI state stays in `useState`.

Mutations are commands ([`command.ts`](../../packages/client-runtime/src/state/command.ts)),
started with [`useAtomCommand`](../../apps/web/src/hooks/useAtomCommand.ts) or `useAction`. A
command settles into a result instead of rejecting, so a handler needs no `catch`: check for
`Success`, treat an interrupt (an aborted run) as no error, and show anything else. Every failure
is logged as a warning and every defect as an error, with only sanitized attributes.

## Feedback

- A button's command runs through [`useAction`](../../apps/web/src/hooks/useAction.ts): the
  control disables while it runs, a spinner appears only if it is slow, and a failure becomes a
  toast. An error that belongs to a field, as in `InlineForm`, stays inline.
- A page that reads a live view renders
  [`LiveViewFailure`](../../apps/web/src/components/LiveViewFailure.tsx) when the view's result is a
  failure, and no skeleton then, so an ended view never looks like loading or like fresh data.
- A destructive action asks first with `confirm()` from
  [`confirmDialog.ts`](../../apps/web/src/confirmDialog.ts), never `window.confirm`.
- An indicator for work that is usually fast (a spinner, a skeleton, "Reconnecting…") waits for
  [`useDelayedStatus`](../../apps/web/src/hooks/useDelayedStatus.ts), so it never flashes. Relative
  times read the one shared clock through `useRelativeTime`.
- A route that throws or a URL that matches nothing renders the router's default error or
  not-found view inside the app shell ([`router.ts`](../../apps/web/src/router.ts)). The error
  view shows a report to copy: the build's `APP_VERSION`, the route's path, and the error with its
  causes, with hosts, queries and hashes removed, since tokens live there.
- The page loads [`bootstrap.ts`](../../apps/web/src/bootstrap.ts), which imports the app. A
  failed import or start replaces the page with the same report and a reload button. A chunk that
  fails to load after a deploy reloads the page once per build instead, and nothing renders
  once that reload is scheduled.

## Motion

Users keep Toolspell open for hours, often on high-refresh displays, where an animation that never
stops makes the GPU draw every frame. Motion is budgeted like rendering:

- Nothing loops except the `Spinner`, which is for short pending work. A status that can last
  (connecting, reconnecting, running) is static. Skeletons use the stepped `animate-skeleton`,
  which holds its opacity for most of each cycle, so the compositor draws a handful of frames per
  cycle. Tailwind's `animate-pulse`, `animate-ping`, and `animate-bounce` change every frame.
- Transitions name their properties (`transition-colors`, `transition-[box-shadow,translate]`).
  `transition-all` also animates layout and theme switches. Layout properties such as width do
  not transition; a progress bar jumps to its value. Nor does a value that updates often, such as
  a transform or a number fed by live events: when updates come faster than the transition, it
  never settles. One-shot transitions on hover, focus, press, open, and close are fine.
- No fixed full-viewport layer that stays mounted, such as a noise or vignette overlay: the
  compositor blends it again on every frame anything below it changes. Put a texture in the
  surface's own background. A dialog backdrop is fine; it exists only while the dialog is open.
- `prefers-reduced-motion: reduce` cuts every animation and transition to one instant step in
  [`styles.css`](../../apps/web/src/styles.css), so components need no `motion-safe:` variants.

`toolspell/no-costly-motion` enforces the class rules in `apps/web/src`, including in shadcn
output, which ships `transition-all` and `animate-pulse`. Rules in `styles.css` follow them by
review; a new `infinite` animation there loops too.

## React Compiler

The compiler memoizes a component or hook only when it can prove the code follows React's rules.
Anything it can't prove makes it skip the whole function without a build error.

Every file under `apps/web/src` must compile. Lint makes those rules errors there, and
`toolspell/no-manual-memo` rejects `useMemo` and `useCallback`, which the compiler makes redundant.
A `use*` helper that calls no hook is compiled as a plain function and caches nothing;
`toolspell/no-hookless-use-function` rejects it. Lint misses some bailouts, notably `try` with
`finally` and `throw` inside `try`, so
[`reactCompilerCoverage.test.ts`](../../apps/web/src/reactCompilerCoverage.test.ts) compiles every
file and fails on any skip. Async handlers rarely need `finally`: settle the promise into a value
with `.then(onSuccess, onFailure)` and continue after the `await`.

## Effects

React effects are for synchronizing with something outside React. Derive in render and act in
handlers instead of syncing state. Work that must happen before the first render, such as
exchanging a pairing token, and services that live as long as the page, such as the theme and the
document title, start in [`appInit.ts`](../../apps/web/src/appInit.ts), not in an effect.

## In review

- Hold only the changed lines to these rules. Class order, aesthetic preference, and untouched
  older code are not findings, and a pull request owes no cleanup beyond its scope.
- Lint already enforces the shadcn rules and `toolspell/no-costly-motion`; don't report those
  again.
