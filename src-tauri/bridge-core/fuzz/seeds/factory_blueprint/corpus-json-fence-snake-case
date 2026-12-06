Here's the plan for the last-login feature.

```json
{
  "title": "Show last login",
  "goal": "Users see when they last signed in.",
  "summary": "Add the column, return it from /me, then show it.",
  "acceptance_criteria": ["The profile page shows the last sign-in time"],
  "tasks": [
    {"key": "db", "title": "Add last_login column", "risk": "High", "depends_on": []},
    {"key": "api", "title": "Return last_login from GET /me", "risk": "Medium", "depends_on": ["db"]},
    {"key": "ui", "title": "Show it on the profile page", "risk": "Low", "depends_on": ["api"]}
  ]
}
```
