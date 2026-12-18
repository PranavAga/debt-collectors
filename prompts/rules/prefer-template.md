Fix one SonarQube issue in `{{file}}`, line {{line}}: {{message}}

The code around it:
```ts
{{snippet}}
```

The fix: replace the string concatenation (`+`) on line {{line}} with one template literal that builds exactly the same string.
Example: `super(__dirname + '/template', x);` becomes ``super(`${__dirname}/template`, x);``

- Change line {{line}} only, with one `apply_patch`. If the concatenation continues on the next lines, include those lines and nothing else.
- Keep every part in the same order. Put expressions in `${...}` and literal text as it is; don't add or drop spaces.
- Don't reformat, rename or add comments.
