# NemeXUS — Google Apps Script Backend

This folder contains the complete Google Apps Script backend for the NemeXUS Water Billing System.

## How to deploy

1. Open your Google Sheet (the same one the app uses as its database).
2. Click **Extensions → Apps Script**.
3. Delete all existing code in the editor.
4. Copy the entire contents of `Code.gs` from this folder.
5. Paste it into the Apps Script editor.
6. Click **Save** (Ctrl+S).
7. Click **Deploy → New deployment**.
8. Select type: **Web app**.
9. Set **Execute as**: Me (or the account that owns the sheet).
10. Set **Who has access**: Anyone (for mobile) or Anyone with Google account (for web portal).
11. Click **Deploy** and copy the Web App URL.
12. Paste that URL into `AppConfig.kt` → `BASE_URL`.

## Configuration constants (top of Code.gs)

If your Sales/Billing/Customer data lives in a **separate** Google Spreadsheet from the one the script is bound to, fill in these constants:

```javascript
var WEB_SALES_SPREADSHEET_ID = "";   // leave blank if same spreadsheet
var WEB_SALES_SHEET_GID      = "";   // GID of the Sales tab
var WEB_BILLING_SHEET_GID    = "";   // GID of the Billing tab
var WEB_CUSTOMER_SHEET_GID   = "";   // GID of the Customerdetails tab
```

To find a sheet's GID: open the sheet, look at the URL — the number after `#gid=` is the GID.

Leave all values as `""` to use name-based fallback (recommended for same-spreadsheet deployments).

## Required sheet tabs

| Sheet name      | Purpose                          |
|-----------------|----------------------------------|
| `Customerdetails` | Master customer list           |
| `Readings`      | Meter reading history            |
| `Billing`       | Billing records                  |
| `Sales`         | Web cashiering / POS sales       |
| `users`         | Login credentials                |
| `AppControl`    | Remote app configuration flags   |

## Sheet headers — exact column order

### Customerdetails

```
AccountNo | CustomerName | Address | MeterNo | AccountType | AccountStatus | ...
```

> **Alias note:** The API response adds `Customer` (= `CustomerName`), `Type` (= `AccountType`), and `Status` (= `AccountStatus`) to every customer record so that older Android code that references these legacy field names continues to work without changes to the sheet.

### Readings

```
ReadingID | Timestamp | ReaderID | AccountNo | Customer |
MeterNo | PrevRdg | PresRdg | ReadingDate | Consumption |
BillingMonth | DeviceID
```

The script creates these headers automatically if the Readings sheet is empty.

### Billing

```
BillID | BillingMonth | AccountNo | Customer | Address | MeterNo |
PrevRdg | PresRdg | Consumption | PeriodFrom | PeriodTo |
TotalAmountDue | PaymentStatus | AmountPaid | Balance |
Arrears | Surcharges | SurchargeWaived | Installment | Advances |
DueDate | GeneratedBy | Reader | Timestamp | DeviceID
```

> **Important:** `TotalAmountDue` is the canonical column name. The Apps Script also accepts `TotalAmount` from older Android payloads as a fallback, but the sheet itself must use `TotalAmountDue`.

> **Adjustment lookup:** `handleGetAdjustments` searches the Billing sheet by `AccountNo`. If the Billing sheet has no `AccountNo` column, adjustments always return zero — add the column to enable proper lookup.

### Sales

```
SaleID | ReceiptNo | BillID | BillingMonth | AccountNo | Customer |
Address | MeterNo | AmountPaid | ArrearsCovered | SurchargesCovered |
InstallmentAmount | Advances | ChangeAmount | PaymentMethod |
CashierID | DeviceID | PaymentDate | Remarks
```

### users

```
username | password | role | fullName | ...
```

The login handler also tries `Username`, `Password`, `Role`, `FullName` variants.

### AppControl

Any key-value structure. The entire sheet is returned as a flat object keyed by the first column.

## API routes

### GET

| `action` param      | Handler                      | Description                              |
|---------------------|------------------------------|------------------------------------------|
| `login`             | `handleLogin`                | Authenticate from `users` sheet          |
| `ping`              | —                            | Returns `{ ok: true, pong: true }`       |
| `appcontrol`        | `handleAppControl`           | Returns AppControl sheet as object       |
| `getlatestreading`  | `handleGetLatestReading`     | Latest reading for an account/meter      |
| `getadjustments`    | `handleGetAdjustments`       | Arrears/surcharges from latest unpaid bill |
| `getrowbymeteerno`  | `handleGetRowByMeterNo`      | Customer record by meter number          |
| `getbilling`        | `handleGetBilling`           | All billing records                      |
| `getbillingforaccount` | `handleGetBillingForAccount` | Billing for one account               |
| `searchbilling`     | `handleSearchBilling`        | Billing search by keyword                |
| `searchcustomer`    | `handleSearchCustomer`       | Customer search by keyword               |
| *(default)*         | —                            | Full customer list with aliases          |

### POST

| `action` / `op`               | Handler                      | Description                        |
|-------------------------------|------------------------------|------------------------------------|
| `addreading`                  | `handleAddReading`           | Append new meter reading           |
| `addbill`                     | `handleAddBill`              | Append new billing record          |
| `savewebsale` / `savepos`     | `handleSaveWebSale`          | Record a payment/sale              |
| `markbillingpaid` / `markbillingstatus` | `handleMarkBillingStatus` | Update payment status         |
| `updatecustomer` / `update`   | `handleUpdateCustomer`       | Update customer record             |
| `addcustomer` / `create`      | `handleAddCustomer`          | Add new customer                   |
| `deletecustomer`              | `handleDeleteCustomer`       | Delete customer record             |

## Testing addReading after deployment

Use any REST client (Postman, curl, etc.) with a POST to the Web App URL:

```json
{
  "action": "addReading",
  "ReaderID": "Juan dela Cruz",
  "AccountNo": "ACC-001",
  "Customer": "DELA CRUZ, JUAN",
  "MeterNo": "12345",
  "PrevRdg": "100.00",
  "PresRdg": "115.00",
  "ReadingDate": "2026-05-01",
  "Consumption": "15.00",
  "BillingMonth": "2026-05",
  "DeviceID": "abc123device"
}
```

Expected response:

```json
{
  "ok": true,
  "success": true,
  "message": "Reading saved",
  "ReadingID": "RDG-20260501-143012-482",
  "row": 2
}
```

## Notes

- `handleAddReading` always **appends** a new row — it never updates existing rows.
- `ReadingID` and `Timestamp` are generated server-side; do not send them from Android.
- `Consumption` is recalculated server-side (`PresRdg − PrevRdg`); the value sent from Android is ignored.
- The script rejects readings where `PresRdg < PrevRdg`.
- `handleGetAdjustments` returns `paymentStatus`, `amountPaid`, `balance`, `surchargeWaived`, and `dueDate` in addition to `arrears`, `surcharges`, `installment`, `advances`, and `discounts`.
- Web cashiering routes (`savewebsale`, `markbillingpaid`, etc.) support JSON body, URL-encoded body, and `e.parameter` (query string) formats interchangeably.
