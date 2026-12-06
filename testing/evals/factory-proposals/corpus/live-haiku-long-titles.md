I haven't inspected the codebase, so the task breakdown below assumes a typical layout. Task 1 is discovery and will confirm or correct those assumptions before the export work starts.

```bridge-factory-blueprint
{
  "version": 1,
  "title": "Shared CSV export service for reports and admin",
  "goal": "Add CSV export backed by one shared export service, used by both the reports API and the admin API, with an Export button on each page that calls them.",
  "summary": "Discover the existing reports and admin endpoints and pages, build one shared CSV export service, wire it into both APIs, add an Export button to each page, and cover it with tests. The admin endpoint is high risk because it exposes data behind admin authorization and must enforce the same access checks as the rest of the admin API.",
  "tasks": [
    {
      "key": "discover-export-surfaces",
      "title": "Map existing reports and admin API endpoints, pages, auth middleware, and data-access code to confirm export integration points",
      "risk": "low",
      "dependsOn": []
    },
    {
      "key": "shared-export-service",
      "title": "Create the shared CSV export service: column definitions, RFC 4180 escaping (quotes, commas, newlines, leading formula characters), streaming output, and Content-Type/Content-Disposition helpers",
      "risk": "medium",
      "dependsOn": ["discover-export-surfaces"]
    },
    {
      "key": "reports-api-export",
      "title": "Add a CSV export endpoint to the reports API that calls the shared export service with the reports dataset and existing report filters",
      "risk": "medium",
      "dependsOn": ["shared-export-service"]
    },
    {
      "key": "admin-api-export",
      "title": "Add a CSV export endpoint to the admin API that calls the shared export service, enforcing the same admin authorization and audit logging as other admin reads",
      "risk": "high",
      "dependsOn": ["shared-export-service"]
    },
    {
      "key": "reports-page-export-button",
      "title": "Add an Export button to the reports page that calls the reports export endpoint and handles download, loading, and error states",
      "risk": "low",
      "dependsOn": ["reports-api-export"]
    },
    {
      "key": "admin-page-export-button",
      "title": "Add an Export button to the admin page that calls the admin export endpoint and handles download, loading, and error states",
      "risk": "low",
      "dependsOn": ["admin-api-export"]
    },
    {
      "key": "export-tests",
      "title": "Add unit tests for CSV escaping and column handling, endpoint tests for both APIs (format, filters, empty results), and authorization tests showing non-admins are denied the admin export",
      "risk": "medium",
      "dependsOn": ["reports-page-export-button", "admin-page-export-button"]
    },
    {
      "key": "verify-and-document",
      "title": "Run the full test suite and the app to confirm both Export buttons download valid CSV, then document the export endpoints and service usage",
      "risk": "low",
      "dependsOn": ["export-tests"]
    }
  ]
}
```

**Assumptions and choices**

- **Shared service:** one module that both APIs import. Each API supplies its own column definitions and row source, so the service does not know about reports or admin data.
- **Admin authorization:** the admin export reuses the existing admin auth middleware and audit logging. It does not add a separate permission path.
- **Escaping:** the service escapes values that start with `=`, `+`, `-`, or `@` to block CSV formula injection. This is a deliberate choice, so tell me if you want plain RFC 4180 output.
- **Risk:** only the admin endpoint is high risk, because it exposes admin-scoped data.