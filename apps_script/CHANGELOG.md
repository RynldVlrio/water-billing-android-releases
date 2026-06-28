# Apps Script Changelog

## 2026-05-01 (Revision 2 — Sheet structure correction)

### Trigger
User provided the actual Google Sheet tab names and exact column headers. The initial Code.gs generated in Revision 1 used wrong sheet names and simplified/removed web cashiering logic. Entire script was rewritten.

### Restored from original web cashiering script

- `WEB_SALES_SPREADSHEET_ID` — external spreadsheet support (leave blank for same-spreadsheet)
- `WEB_SALES_SHEET_GID`, `WEB_BILLING_SHEET_GID`, `WEB_CUSTOMER_SHEET_GID` — GID-based sheet lookup constants
- `WEB_CUSTOMER_FALLBACK_NAMES` array — tries `["Customerdetails", "CustomerDetails", "Customer Details", "Customers"]` in order
- `WEB_SALES_VERSION = "2.1"` version constant
- `getSpreadsheet()` — returns external or active spreadsheet depending on `WEB_SALES_SPREADSHEET_ID`
- `getSheetByGid(ss, gid)` — GID-based sheet lookup with name fallback
- `getCustomerSheet()`, `getBillingSheet()`, `getWebSalesSheet()` — GID-first accessors
- `parseWebSalesRequest(e, fallbackBody)` — merges `e.parameter`, URL-encoded body, and JSON body for maximum compatibility
- `parseUrlEncoded(str)` — decodes URL-encoded POST body
- `parseRequestBody(e)` — unified body parser (JSON → URL-encoded → e.parameter)
- `handleMarkBillingStatusInternal(body)` — separate internal function called by both `markbillingpaid` and `markbillingstatus` routes; recalculates `Balance = TotalAmountDue − AmountPaid`
- `firstDefined(h, keys)` — returns the column index for the first matching header name
- All GET and POST routes: `login`, `ping`, `searchcustomer`, `savepos`, `update`, `create`, plus all original routes
- `handleLogin(params)` — reads from `users` sheet with multiple column name variants
- `handleAppControl(params)` — reads from `AppControl` sheet

### Changed — correct sheet name

- All references to `"Customers"` replaced with `"Customerdetails"` (`SHEET_CUSTOMERS` constant)
- `getCustomerSheet()` now tries `WEB_CUSTOMER_FALLBACK_NAMES` array instead of a single hardcoded name

### Changed — customer field aliasing

- Added `addCustomerAliases(obj)` which injects `Customer = CustomerName`, `Type = AccountType`, `Status = AccountStatus` into every customer record returned by the API
- This makes the Android `SheetRow` data class work with both old (`Customer`) and new (`CustomerName`) field names without changing the sheet

### Changed — Sales header mapping

The initial Code.gs wrote to simplified column names. Updated to match exact Sales sheet headers:

| Field written | Old (wrong) | New (correct) |
|---------------|-------------|---------------|
| Payment amount | `Amount` | `AmountPaid` |
| Arrears covered | *(missing)* | `ArrearsCovered` |
| Surcharges covered | *(missing)* | `SurchargesCovered` |
| Installment | *(missing)* | `InstallmentAmount` |
| Advances | *(missing)* | `Advances` |
| Change given | *(missing)* | `ChangeAmount` |
| Date of payment | `Timestamp` | `PaymentDate` |
| Notes/remarks | `Notes` | `Remarks` |
| Receipt number | *(missing)* | `ReceiptNo` |
| Bill reference | *(missing)* | `BillID` |
| Cashier | *(missing)* | `CashierID` |
| Device | *(missing)* | `DeviceID` |

### Changed — Billing: TotalAmountDue

- `handleAddBill` now reads `body.TotalAmountDue` (with `body.TotalAmount` as fallback for older Android payloads)
- Writes to `TotalAmountDue` column (not `TotalAmount`)
- Sets `Balance = TotalAmountDue` on bill creation
- Sets `SurchargeWaived = body.SurchargeWaived || "NO"` (defaults to `"NO"`)
- Writes `GeneratedBy` from `body.GeneratedBy || body.Reader` (accepts both field names)
- Also writes `Reader` column if present (for backwards compatibility)

### Changed — handleGetAdjustments

Now returns the full set of fields needed by BillingActivity:

```json
{
  "ok": true,
  "arrears": 150.00,
  "surcharges": 25.00,
  "installment": 0,
  "advances": 0,
  "discounts": 0,
  "paymentStatus": "UNPAID",
  "amountPaid": 0,
  "balance": 500.00,
  "surchargeWaived": "NO",
  "dueDate": "2026-05-15"
}
```

Returns zeros with `_note` if Billing sheet has no `AccountNo` column.

### Known limitation — Billing AccountNo column

`handleGetAdjustments` matches by the `AccountNo` column in the Billing sheet. If this column does not exist, all adjustment fields return `0`. **Action required:** verify the Billing sheet has an `AccountNo` column.

---

## 2026-05-01 (Revision 1 — ReadingActivity integration)

### Functions changed

#### handleAddReading — REWRITTEN
- Now **always appends** a new row to the Readings sheet. Never updates or overwrites existing rows.
- Accepts exactly: `action`, `ReaderID`, `AccountNo`, `Customer`, `MeterNo`, `PrevRdg`, `PresRdg`, `ReadingDate`, `Consumption`, `BillingMonth`, `DeviceID`.
- Ignores billing/payment/sales fields if accidentally sent (e.g. Address, Type, PeriodFrom, PeriodTo, Timestamp, BillID, Arrears, etc.).
- Generates `ReadingID` server-side using format `RDG-yyyyMMdd-HHmmss-rand3`.
- Generates `Timestamp` server-side.
- Recalculates `Consumption = PresRdg - PrevRdg` server-side for safety.
- Rejects request if `PresRdg < PrevRdg` with `{ ok: false, error: "..." }`.
- Normalizes `BillingMonth` to `YYYY-MM`.
- Normalizes `ReadingDate` to `YYYY-MM-DD`; defaults to today if blank.
- Returns `{ ok, success, message, ReadingID, row }`.
- Routes on `action` field (also accepts legacy `op` field).

#### handleGetLatestReading — UPDATED
- Reads from the **Readings** sheet only (not Customers or Billing).
- Matches by `AccountNo` first; falls back to `MeterNo` if AccountNo is missing.
- Searches from bottom to top of the Readings sheet to get the newest reading.
- Returns latest `PresRdg` as `PrevRdg` for the next reading entry.
- Returns `{ ok, success, AccountNo, MeterNo, PrevRdg, PresRdg }`.
- Returns `PrevRdg: "0.00"` with message if no previous reading exists.

#### doPost — UPDATED
- Routes on `body.action` first, then `body.op` as legacy fallback.
- Both `action: "addReading"` and `op: "addReading"` are accepted (backwards compatible with offline queue).

### Android payload fields removed (Revision 1)

These fields were present in the old `readingBody` in `SoaPreviewActivity.kt` but do not exist in the Readings sheet — they are no longer sent:

| Removed field | Reason |
|---------------|--------|
| `sheet` | Internal, never needed by API |
| `Address` | Not in Readings schema |
| `Type` | Not in Readings schema |
| `PeriodFrom` | Belongs in Billing, not Readings |
| `PeriodTo` | Belongs in Billing, not Readings |
| `Timestamp` | Now generated server-side |

### Android payload fields renamed (Revision 1)

| Old Android field | New Android field | Readings sheet column |
|-------------------|-------------------|-----------------------|
| `op` | `action` | — (routing key) |
| `Reader` | `ReaderID` | `ReaderID` |
| *(not sent)* | `ReadingDate` | `ReadingDate` |
| *(not sent)* | `DeviceID` | `DeviceID` |

### Routes intentionally left untouched (Revision 1)
- `savewebsale` / `handleSaveWebSale`
- `markbillingpaid` / `markbillingstatus` / `handleMarkBillingStatus`
- `updatecustomer` / `handleUpdateCustomer`
- `addcustomer` / `handleAddCustomer`
- `deletecustomer` / `handleDeleteCustomer`
- `getbilling` / `handleGetBilling`
- `getbillingforaccount` / `handleGetBillingForAccount`
- `searchbilling` / `handleSearchBilling`
- `appcontrol` / `handleAppControl`
- `getrowbymeteerno` / `handleGetRowByMeterNo`
- `handleAddBill` — accepts `op: "addBill"` payload from SoaPreviewActivity, unchanged
