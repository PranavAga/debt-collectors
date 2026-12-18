Fix one SonarQube issue in `{{file}}`, line {{line}}: {{message}}

The code around it:
```ts
{{snippet}}
```

The fix: the `if` branches before line {{line}} all end in `return`, so the `else` on line {{line}} isn't needed. Remove `else {` and its matching closing `}`, and move the block's body out one indentation level (2 spaces).
Example:
```ts
  } else {
    const x = f();
    return x;
  }
```
becomes
```ts
  }
  const x = f();
  return x;
```

- Change only that `else` and its block, with one `apply_patch`. Leave earlier `if` and `else if` branches as they are.
- Keep the block's statements exactly as they are, apart from the indentation.
- Don't reformat other lines, rename or add comments.
