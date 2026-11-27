# Changelog

## 0.4.6

- Create Project from Schema: if the schema import fails or you cancel the table selection, the freshly created empty project is removed again. Before, it stayed behind and took the only project slot on the Free plan.
- Plan-limit errors (for example "Project limit reached") now include a pointer to the pricing page instead of a bare message.

## 0.4.5

- Marketplace listing: clearer title, value-first description, "Testing" category and expanded keywords for discoverability. README now leads with what you get (realistic, FK-consistent data) and a 3-step quick start, and links the login-free sandbox.

## 0.4.4

- Push to Database (server): trigger a server-side push to your target database straight from the extension, matching the JetBrains plugin.

## 0.4.3

- Mock API generation picker: pick which completed generation the mock API serves, so it returns exactly that dataset's rows.

## 0.4.2

- Renamed the "Contract" labels to "OpenAPI" across the UI for clarity (upload an OpenAPI spec to define your own mock endpoints).

## 0.4.1

- Categorical integer columns (status, type, level, priority, …) now generate small realistic codes instead of large random numbers, in sync with the generator.

## 0.4.0

- Create a SeedBase project directly from a schema file in your workspace (SQL, Django models.py, Prisma).
- Pick which tables to push when syncing a schema, with a select-all / deselect-all checkbox.
- Database type is detected automatically from the schema; large SQL dumps are streamed (DDL only).

## 0.3.0

- Enable Mock API: expose a generation as a read-only REST API and copy its URL from the editor.
- Insert Test Data at the caret as SQL, PHP, Python or JSON.

## 0.2.4

- Clearer upgrade hint: when an export format is not available on your plan (for example Parquet on the Free plan), the error now points to upgrading to Pro instead of showing a generic failure. Free includes SQL, CSV and JSON; Parquet is a Pro format.
- Preview row limit is now configurable via the `seedbase.previewRows` setting (default 100).
