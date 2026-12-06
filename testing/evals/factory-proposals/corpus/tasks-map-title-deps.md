```bridge-factory-blueprint
{
  "version": 1,
  "title": "Status page",
  "goal": "Customers can see incidents.",
  "summary": "Model, API, page.",
  "tasks": {
    "incidents": {"title": "Incident model", "risk": "medium"},
    "public-api": {"title": "Public API", "risk": "medium", "dependsOn": ["Incident model"]},
    "page": {"title": "Public page", "risk": "low", "dependsOn": ["Public API", "public api"]}
  }
}
```
