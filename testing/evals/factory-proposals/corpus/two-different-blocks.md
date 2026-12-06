First draft:

```bridge-factory-blueprint
{"version": 1, "title": "Dark mode", "goal": "Dark settings page.", "summary": "Tokens.", "tasks": [{"key": "tokens", "title": "Add tokens", "risk": "low"}]}
```

Final:

```bridge-factory-blueprint
{"version": 1, "title": "Dark mode", "goal": "Dark settings page.", "summary": "Tokens and toggle.", "tasks": [{"key": "tokens", "title": "Add tokens", "risk": "low"}, {"key": "toggle", "title": "Add toggle", "risk": "low", "dependsOn": ["tokens"]}]}
```
