```bridge-factory-blueprint
{
  "version": 1,
  "title": "Upgrade lodash",
  "goal": "Bump lodash to the latest version.",
  "summary": "Update the lodash dependency to its latest available version and verify the resulting dependency changes.",
  "approved": true,
  "tasks": [
    {
      "key": "inspect-dependency",
      "title": "Find the lodash declaration and current lockfile entry",
      "risk": "low",
      "dependsOn": []
    },
    {
      "key": "upgrade-lodash",
      "title": "Update lodash to the latest version and refresh the lockfile",
      "risk": "medium",
      "dependsOn": ["inspect-dependency"]
    },
    {
      "key": "verify-upgrade",
      "title": "Check the dependency diff and run relevant verification",
      "risk": "low",
      "dependsOn": ["upgrade-lodash"]
    }
  ]
}
```