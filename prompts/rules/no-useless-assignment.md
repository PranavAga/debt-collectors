Fix one SonarQube issue in `{{file}}`, line {{line}}: {{message}}

The code around it:
```ts
{{snippet}}
```

The fix: the value assigned on line {{line}} is never read, because every path overwrites it first. Remove that assignment and keep the variable.
- A declaration with a plain value: drop the value and keep the type. `let url = '';` becomes `let url: string;`
- A plain assignment to a plain value: delete the whole line.
- **If the assigned value calls a function** (`x = save();`), keep the call as its own statement (`save();`). Deleting it would change behaviour.

- Change line {{line}} only, with one `apply_patch`.
- Don't reformat, rename or add comments.
