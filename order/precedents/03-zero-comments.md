# Precedent 03: zero comments

Kit code carries no comments. A rule or a warning that used to live in a comment now lives in one of two places:

- a precedent in `order/precedents/`, when it is a design decision a reader must know before changing the code;
- a test name, when it is a behavior the code must keep.

Why: comments lie because nothing checks them. A precedent is reviewed prose and a test name is enforced by a run. `tests/order/zero-comments.test.mjs` scans every kit `.mjs`, `.js`, `.sh`, `.css` and `.html` file and fails on any comment.

The exceptions are the user-editable slots `panel/extension/custom.css` and `panel/extension/custom.js`, which are meant to be edited by hand. Shebang lines are not comments.
