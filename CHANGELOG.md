# Changelog

## 0.2.4

- Clearer upgrade hint: when an export format is not available on your plan (for example Parquet on the Free plan), the error now points to upgrading to Pro instead of showing a generic failure. Free includes SQL, CSV and JSON; Parquet is a Pro format.
- Preview row limit is now configurable via the `seedbase.previewRows` setting (default 100).
