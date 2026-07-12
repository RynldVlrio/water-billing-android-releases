// ============================================================
// MERGED_DEPLOY_READY.gs — NemeXUS Water Billing System
// Google Apps Script | Bound to the NemeXUS Google Sheet
// ============================================================
//
// BASE:   deployed_current_mobile_stable.gs  (Android mobile, currently live)
// MERGED: web cashiering improvements from CustomerList.gs
//
//   Changes from base:
//     + WEB_SALES_HEADERS constant  — new Sales schema (19 columns)
//     + doGet route "getbillingbyid" — look up one bill by BillID
//     + handleSearchBilling         — field-specific search, UNPAID/PARTIAL first
//     + handleGetBillingById        — new function (GET ?op=getbillingbyid)
//     + handleSaveWebSale           — BillID-based: appends Sales + updates Billing atomically
//     + generateReceiptNo           — OR-YYYYMMDD-NNNNNN daily sequence
//     + findHeaderIndex             — header lookup helper (alias list)
//     + toCanonical                 — case/punctuation-insensitive compare
//     + parseAmount                 — strict numeric parse (returns null on blank)
//
//   Preserved AS-IS (mobile-critical):
//     parseRequestBody, parseUrlEncoded
//     handleAddReading, findExistingReadingByAccountAndMonth
//     handleAddBill, findExistingBillByReadingID, findExistingBillByAccountAndMonth
//     handleGetLatestReading, handleGetAdjustments
//     handleGetBilling, handleGetBillingForAccount
//     handleMarkBillingStatus, handleMarkBillingStatusInternal
//     generateReadingID, generateBillID, generateSaleID
//     addCustomerAliases, ensureReadingsHeaders
//     normalizeBillingMonth, normalizeDateYMD, parseNumberSafe
//     getHeaderMap, firstDefined, rowToObject, jsonResponse, calculateSurcharge
//     handleLogin, handleAppControl, getCustomerList, all Customer CRUD
//
// SHEET TABS (must exist in your spreadsheet):
//   Customerdetails  Readings  Billing  Sales  users  AppControl
//
// ============================================================
// CONFIGURATION — fill in before deploying
// ============================================================

// If Sales/Billing/Customer data lives in a SEPARATE spreadsheet,
// set WEB_SALES_SPREADSHEET_ID to that spreadsheet's ID.
// If everything is in THIS spreadsheet, leave it as "".
var WEB_SALES_SPREADSHEET_ID = "";

// Sheet GIDs (the numeric id after "gid=" in the sheet URL tab).
// Leave "" to fall back to name-based lookup.
var WEB_SALES_SHEET_GID     = "";
var WEB_BILLING_SHEET_GID   = "";
var WEB_CUSTOMER_SHEET_GID  = "";

// Fallback sheet names for each sheet type
var WEB_SALES_FALLBACK_NAME    = "Sales";
var WEB_BILLING_FALLBACK_NAME  = "Billing";
var WEB_CUSTOMER_FALLBACK_NAME = "Customerdetails";
var WEB_CUSTOMER_FALLBACK_NAMES = ["Customerdetails", "CustomerDetails", "Customer Details", "Customers"];

var WEB_SALES_VERSION = "2.2";

// Sheet name constants (this spreadsheet)
var SHEET_CUSTOMERS  = "Customerdetails";
var SHEET_READINGS   = "Readings";
var SHEET_BILLING    = "Billing";
var SHEET_SALES      = "Sales";
var SHEET_USERS      = "users";
var SHEET_APPCONTROL = "AppControl";
var SHEET_STATUS_HISTORY = "StatusHistory";
var SHEET_PENDING_APPROVALS = "PendingApprovals";

var PENDING_APPROVALS_HEADERS = [
  "RequestID", "RequestedAt", "RequestedBy",
  "Op", "TargetAccountNo", "TargetCustomer", "Summary", "Payload",
  "Status", "ResolvedAt", "ResolvedBy", "ResolutionReason"
];

// Ops a specialist must route through the approval queue instead of executing
// directly. Admin and manager calls to these ops bypass the queue (they're
// trusted approvers).
var QUEUE_REVIEW_OPS = {
  "addcustomer":             1,
  "create":                  1,
  "addapplication":          1,
  "updatecustomer":          1,
  "update":                  1,
  "updateapplicationstatus": 1,
  "updatecustomercategory":  1,
  "updatecustomerstatus":    1,
  "setinstallmentplan":      1,
  "releasemeter":            1
};

// Audit log now records which axis changed: APPLICATION (AccountStatus) or
// CATEGORY (AccountCategory). Existing rows without an Axis value are
// assumed to be APPLICATION changes (back-compat with rows from Phase 3).
var STATUS_HISTORY_HEADERS = [
  "Timestamp", "AccountNo", "CustomerId", "Axis", "FromStatus", "ToStatus", "Reason", "ChangedBy"
];

// ──────────────────────────────────────────────────────────────────────────
// AccountStatus = application/approval lifecycle.
// Pending is the only entry state; the other three are all terminal.
// ──────────────────────────────────────────────────────────────────────────
var APPLICATION_STATUSES = ["Pending", "Approved", "Rejected", "Cancelled"];

var ALLOWED_APPLICATION_STATUS_TRANSITIONS = {
  "PENDING":   ["Approved", "Rejected", "Cancelled"],
  "APPROVED":  [],
  "REJECTED":  [],
  "CANCELLED": []
};

// ──────────────────────────────────────────────────────────────────────────
// AccountCategory = operational lifecycle (only meaningful when
// AccountStatus = "Approved"). Categories are freely interchangeable except
// you cannot move out of Disconnected without going back to Active first.
// ──────────────────────────────────────────────────────────────────────────
var CUSTOMER_CATEGORIES = ["Active", "Inactive", "Temporary Disconnected", "Disconnected"];

var ALLOWED_CATEGORY_TRANSITIONS = {
  "ACTIVE":                  ["Inactive", "Temporary Disconnected", "Disconnected"],
  "INACTIVE":                ["Active", "Temporary Disconnected", "Disconnected"],
  "TEMPORARY DISCONNECTED":  ["Active", "Inactive", "Disconnected"],
  "DISCONNECTED":            ["Active"]
};

// Exact Readings column order (must match the sheet)
var READINGS_HEADERS = [
  "ReadingID", "Timestamp", "ReaderID", "AccountNo", "Customer",
  "MeterNo", "PrevRdg", "PresRdg", "ReadingDate", "Consumption",
  "BillingMonth", "DeviceID"
];

// New Sales schema — must match actual Google Sheet column order
var WEB_SALES_HEADERS = [
  "SaleID", "ReceiptNo", "BillID", "BillingMonth", "AccountNo", "Customer", "Address", "MeterNo",
  "AmountPaid", "WithholdingTax", "EWTCertNo",
  "ArrearsCovered", "SurchargesCovered", "InstallmentAmount", "Advances",
  "ChangeAmount", "PaymentMethod", "CashierID", "DeviceID", "PaymentDate", "Remarks"
];

// Collection types for multi-source collections (web portal)
var COLLECTION_TYPES = {
  WATER_BILL:          "Water Bill",
  INSTALLATION_FEE:    "Installation Fee",
  PIPE_HOSE:           "Pipe Hose",
  SURCHARGE:           "Surcharge",
  LATE_PENALTY:        "Late Payment Penalty",
  ARREARS:             "Arrears",
  INSTALLMENT:         "Installment",
  ADVANCE_PAYMENT:     "Advance Payment",
  DISCOUNT_ADJUSTMENT: "Discount Adjustment",
  OTHER:               "Other"
};

var PAYMENT_PLANS = ["FULL", "DOWNPAYMENT", "INSTALLMENT", "PARTIAL", "NONE"];

// Additional Sales sheet columns for non-water-bill collections
var NEW_SALES_COLUMNS = [
  "CollectionType", "ItemDescription", "Quantity", "UnitPrice",
  "GrossAmount", "DiscountAmount", "NetAmount", "PaymentPlan", "ApplicationID",
  // Priority-split payment breakdown (one Sales row spanning water + other payables)
  "WaterAmount", "PayablesAmount", "PayablesBreakdown",
  // Cash collected against the bill's locked-in late-payment penalty.
  // Reported separately from SurchargesCovered (which is the rolled-in
  // past-due penalty on prior bills) so daily-summary tells the two apart.
  "LatePenaltyCovered"
];

// Segregated collection tracking sheets
var SHEET_NAME_COLLECTION_ITEMS   = "CollectionItems";
var SHEET_NAME_DAILY_CASH_SUMMARY = "DailyCashSummary";
var SHEET_NAME_CUSTOMER_PAYABLES  = "CustomerPayables";
var SHEET_NAME_PROMOS             = "Promos";

// Promos sheet schema — admin-managed monthly discounts applied at bill
// generation. One promo can be Active per BillingMonth (enforced on create).
var PROMOS_HEADERS = [
  "PromoID", "Name", "Description", "BillingMonth",
  "Type",          // FIXED | PERCENT
  "Amount",        // peso amount when Type=FIXED, percent rate when PERCENT
  "Cap",           // max peso discount when Type=PERCENT (0 = no cap)
  "EligibleStatus",// usually "Active" — customer-status filter
  "Active",        // YES | NO
  "CreatedBy", "CreatedDate", "LastModifiedBy", "LastModifiedDate"
];

// Customer status values
var CUSTOMER_STATUS_PENDING      = "PENDING";
var CUSTOMER_STATUS_ACTIVE       = "Active";
var CUSTOMER_STATUS_INACTIVE     = "Inactive";
var CUSTOMER_STATUS_CANCELLED    = "Cancelled";
var CUSTOMER_STATUS_DISCONNECTED = "Disconnected";

// ============================================================
// ROLE-BASED ACCESS CONTROL (Phase 1: foundation)
// ============================================================
// Set to false to temporarily fail-open while migrating users to a
// canonical Accessibility value on the users sheet.
var ENFORCE_ROLE_POLICY = true;

var ROLE_ADMIN      = "admin";
var ROLE_MANAGER    = "manager";
var ROLE_CASHIER    = "cashier";
var ROLE_SPECIALIST = "specialist";
var ROLE_FINANCE    = "finance";
var ROLE_METER_READER = "meter_reader";
// Demo / guest viewer — recognised by the backend so handleLogin returns
// "demo" instead of defaulting to "cashier". The role intentionally does
// not appear in any ROLE_POLICY entry, so every write op is default-denied.
var ROLE_DEMO       = "demo";

// Map of op -> array of allowed roles. Ops NOT listed here are open to any
// authenticated caller (read-only ops, debug pings, etc.).
var ROLE_POLICY = {
  // Cashier flow
  "processpriorityorder":  [ROLE_ADMIN, ROLE_CASHIER],
  "previewpriorityorder":  [ROLE_ADMIN, ROLE_MANAGER, ROLE_CASHIER],
  "savemisccollection":    [ROLE_ADMIN, ROLE_CASHIER],
  "savedailycashsummary":  [ROLE_ADMIN, ROLE_CASHIER],
  "savewebsale":           [ROLE_ADMIN, ROLE_CASHIER],
  "savepos":               [ROLE_ADMIN, ROLE_CASHIER],
  "markbillingpaid":       [ROLE_ADMIN, ROLE_CASHIER],
  "markbillingstatus":     [ROLE_ADMIN, ROLE_CASHIER],
  "applypaymenttopayable": [ROLE_ADMIN, ROLE_CASHIER],

  // Promo management — admin only (manager can be added later if desired)
  "addpromo":              [ROLE_ADMIN],
  "updatepromo":           [ROLE_ADMIN],
  "deletepromo":           [ROLE_ADMIN],
  "togglepromo":           [ROLE_ADMIN],
  "applypromobackfill":    [ROLE_ADMIN],
  "removepromofrombill":   [ROLE_ADMIN],

  // Account specialist flow (approval queue lands in Phase 3)
  "addcustomer":           [ROLE_ADMIN, ROLE_SPECIALIST],
  "create":                [ROLE_ADMIN, ROLE_SPECIALIST],
  "addapplication":        [ROLE_ADMIN, ROLE_SPECIALIST],
  "updatecustomer":        [ROLE_ADMIN, ROLE_SPECIALIST],
  "update":                [ROLE_ADMIN, ROLE_SPECIALIST],
  "setinstallmentplan":    [ROLE_ADMIN, ROLE_SPECIALIST],

  // Manager + admin (and specialist via approval queue in Phase 3)
  "updateapplicationstatus": [ROLE_ADMIN, ROLE_MANAGER, ROLE_SPECIALIST],
  "updatecustomercategory":  [ROLE_ADMIN, ROLE_MANAGER, ROLE_SPECIALIST],
  "updatecustomerstatus":    [ROLE_ADMIN, ROLE_MANAGER, ROLE_SPECIALIST], // legacy alias
  "releasemeter":            [ROLE_ADMIN, ROLE_MANAGER, ROLE_SPECIALIST],
  "migrateregulartoapproved": [ROLE_ADMIN],
  "migrateoldcustomers":       [ROLE_ADMIN],
  "migrateoldreadings":        [ROLE_ADMIN],
  "migrateoldbilling":         [ROLE_ADMIN],
  "deduplicatecustomers":      [ROLE_ADMIN],
  "fuzzydeduplicatecustomers": [ROLE_ADMIN],
  "listduplicatemeters":       [ROLE_ADMIN],

  // Approval queue (Phase 3)
  "getpendingapprovals":       [ROLE_ADMIN, ROLE_MANAGER],
  "getpendingapprovalscount":  [ROLE_ADMIN, ROLE_MANAGER],
  "approverequest":            [ROLE_ADMIN, ROLE_MANAGER],
  "bulkapproverequest":        [ROLE_ADMIN, ROLE_MANAGER],
  "rejectrequest":             [ROLE_ADMIN, ROLE_MANAGER],
  "getmyrequests":             [ROLE_ADMIN, ROLE_MANAGER, ROLE_SPECIALIST, ROLE_CASHIER],

  // Mobile meter reader flow
  "addreading":            [ROLE_ADMIN, ROLE_METER_READER],
  "addbill":               [ROLE_ADMIN, ROLE_METER_READER],

  // Admin-only
  "deletecustomer":        [ROLE_ADMIN],
  "fixdoublechargedbills": [ROLE_ADMIN],
  "setupautoclosetrigger": [ROLE_ADMIN],
  "removeautoclosetrigger":[ROLE_ADMIN]
};

function normalizeRole_(value) {
  var k = String(value || "").trim().toLowerCase().replace(/[^a-z]/g, "");
  if (k === "admin")                                return ROLE_ADMIN;
  if (k === "manager")                              return ROLE_MANAGER;
  if (k === "cashier")                              return ROLE_CASHIER;
  if (k === "specialist" || k === "accountspecialist") return ROLE_SPECIALIST;
  if (k === "finance")                              return ROLE_FINANCE;
  if (k === "meterreader" || k === "reader" || k === "biller") return ROLE_METER_READER;
  if (k === "demo" || k === "guest" || k === "viewer") return ROLE_DEMO;
  return "";
}

// Looks up the caller's role from the users sheet using body.CallerEmail.
// Returns "" if not found / no role assigned.
function getCallerRole_(body) {
  try {
    var email = String((body && (body.CallerEmail || body.callerEmail)) || "").trim().toLowerCase();
    if (!email) return "";
    var sheet = getUsersSheet();
    var data = sheet.getDataRange().getValues();
    if (!data || !data.length) return "";
    var headers = data[0];
    var iEmail = -1, iRole = -1;
    for (var c = 0; c < headers.length; c++) {
      var h = String(headers[c] || "").trim().toLowerCase();
      if (h === "email") iEmail = c;
      if (h === "accessibility" || h === "role" || h === "designation") {
        if (iRole === -1) iRole = c;
      }
    }
    if (iEmail === -1 || iRole === -1) return "";
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][iEmail] || "").trim().toLowerCase() === email) {
        return normalizeRole_(data[i][iRole]);
      }
    }
  } catch (ex) {
    Logger.log("getCallerRole_ failed: " + ex.message);
  }
  return "";
}

function checkRolePolicy_(op, body) {
  if (!ENFORCE_ROLE_POLICY) return { ok: true };
  var allowed = ROLE_POLICY[op];
  if (!allowed) return { ok: true }; // No policy = open to any authenticated caller
  var role = getCallerRole_(body);
  if (!role) {
    return { ok: false, error: "Access denied: caller email is missing or not registered in the users sheet." };
  }
  for (var i = 0; i < allowed.length; i++) {
    if (allowed[i] === role) return { ok: true, role: role };
  }
  return {
    ok: false,
    error: "Access denied: your role (" + role + ") cannot perform '" + op + "'. Allowed roles: " + allowed.join(", ") + "."
  };
}

// Payable status values
var PAYABLE_STATUS_UNPAID   = "UNPAID";
var PAYABLE_STATUS_PARTIAL  = "PARTIAL";
var PAYABLE_STATUS_PAID     = "PAID";
var PAYABLE_STATUS_CANCELLED = "CANCELLED";
// HELD: the payable exists but is locked until a triggering condition is met.
// Used today for pipe-hose advance credits on installment installations — the
// ₱250 advance only unlocks once the installation fee balance hits ₱0.
var PAYABLE_STATUS_HELD     = "HELD";
// APPLIED_TO_BILL: stamped on a credit-style payable (ADVANCE_PAYMENT) once
// it has been consumed against a new water bill. Treated as terminal —
// the payable is no longer eligible to be re-applied on later bills.
var PAYABLE_STATUS_APPLIED_TO_BILL = "APPLIED_TO_BILL";

// Fixed pricing — enforced server-side regardless of client payload.
var INSTALLATION_FEE_FIXED_AMOUNT = 7500;

// When pipe hose is out of stock at installation, this peso amount is split
// off the installation fee and booked as an advance-payment credit on the
// customer's first water bill. ₱250 = 10 m × ₱25/m bundled material value.
var PIPE_HOSE_DEDUCT_AMOUNT = 250;

// Minimum downpayment when an Installation Fee is taken on the Installment
// plan. 40% of the fixed ₱7,500 = ₱3,000. Tune by editing this constant.
var INSTALLATION_FEE_INSTALLMENT_MIN_DOWN = 3000;

var CUSTOMER_PAYABLES_HEADERS = [
  "PayableID", "ApplicationID", "AccountNo", "Customer", "Address", "MeterNo",
  "PayableType", "Description", "ItemDescription",
  "Qty", "Unit", "Rate",
  "GrossAmount", "DiscountAmount", "NetAmount",
  "AmountPaid", "Balance",
  "PaymentPlan", "Status", "Source",
  "CreatedDate", "DueDate", "LastPaymentDate", "Remarks",
  // Term length (3/6/12) and computed minimum monthly due for INSTALLMENT plans
  "TermMonths", "MonthlyDue",
  // Running total of how much of this row's credit has been consumed against
  // water bills. Only meaningful for ADVANCE_PAYMENT rows today; for other
  // payable types it stays 0. Available credit = AmountPaid - AmountAppliedToBill.
  // Status flips to APPLIED_TO_BILL only once available hits 0.
  "AmountAppliedToBill"
];

// Columns that may need to be appended to CustomerPayables for backward compatibility
var NEW_CUSTOMER_PAYABLES_COLUMNS = ["TermMonths", "MonthlyDue", "AmountAppliedToBill"];

var COLLECTION_ITEM_HEADERS = [
  "ItemID", "SaleID", "ReceiptNo", "CollectionType", "Description",
  "ReferenceID", "AccountNo", "Customer", "Qty", "Unit", "Rate",
  "GrossAmount", "DiscountAmount", "NetAmount", "AmountPaid", "Category", "Remarks",
  "PaymentDate", "CashierID"
];

// Columns appended on demand for backward compatibility with existing sheets.
var NEW_COLLECTION_ITEM_COLUMNS = ["PaymentDate", "CashierID"];

var DAILY_CASH_SUMMARY_HEADERS = [
  "SummaryID", "SummaryDate", "CutoffTime", "CashierID", "OpeningCash",
  "WaterCollection", "InstallationCollection", "PipeHoseCollection",
  "SurchargeCollection", "OtherFees", "DiscountsGiven",
  "TotalCash", "TotalNonCash", "GrandTotal", "TransactionCount", "PreparedBy"
];

// ============================================================
// REQUEST BODY PARSING
// ============================================================

function parseRequestBody(e) {
  if (!e) return {};

  // Try JSON postData
  if (e.postData && e.postData.contents) {
    var contents = e.postData.contents;
    var ct = (e.postData.type || "").toLowerCase();

    if (ct.indexOf("application/json") >= 0 || contents.trim().charAt(0) === "{") {
      try { return JSON.parse(contents); } catch (ex) {}
    }
    if (ct.indexOf("application/x-www-form-urlencoded") >= 0) {
      return parseUrlEncoded(contents);
    }
    // Unknown content-type (including text/plain): try JSON then URL-encoded
    try { return JSON.parse(contents); } catch (ex) {}
    try { return parseUrlEncoded(contents); } catch (ex) {}
  }

  // Fallback to URL parameters
  if (e.parameter) return e.parameter;
  return {};
}

function parseUrlEncoded(str) {
  var result = {};
  if (!str) return result;
  str.split("&").forEach(function(pair) {
    var idx = pair.indexOf("=");
    if (idx < 0) return;
    var key = decodeURIComponent(pair.substring(0, idx).replace(/\+/g, " "));
    var val = decodeURIComponent(pair.substring(idx + 1).replace(/\+/g, " "));
    result[key] = val;
  });
  return result;
}

// ============================================================
// ROUTING — doGet
// ============================================================

function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  var op = (params.op || params.action || "").toString().trim().toLowerCase();

  // Role-based access check (Phase 1). "login" and "ping" are exempt — login
  // is how you GET your role in the first place; ping is health-check only.
  if (op !== "login" && op !== "ping") {
    var getPolicy = checkRolePolicy_(op, params);
    if (!getPolicy.ok) return jsonResponse({ ok: false, error: getPolicy.error });
  }

  try {
    switch (op) {
      case "login":
        return handleLogin(params);
      case "ping":
        return jsonResponse({ ok: true, version: WEB_SALES_VERSION, message: "NemeXUS backend is up" });
      case "appcontrol":
        return handleAppControl(params);
      case "getlatestreading":
        return handleGetLatestReading(params);
      case "getalllatestreadings":
        return handleGetAllLatestReadings(params);
      case "getadjustments":
      case "getadjustmentsforaccount":
        return handleGetAdjustments(params);
      case "getrowbymeteerno":
        return handleGetRowByMeterNo(params);
      case "getbilling":
        return handleGetBilling(params);
      case "getbillingforaccount":
        return handleGetBillingForAccount(params);
      case "getbillingbyid":
      case "getbillbyid":
        return handleGetBillingById(params);
      case "searchbilling":
        return handleSearchBilling(params);
      case "searchcustomer":
        return handleSearchCustomer(params);
      case "getcustomerrecords":
        return handleGetCustomerRecords(params);
      case "getdailysalessummary":
        return handleGetDailySalesSummary(params);
      case "getmonthlysalessummary":
        return handleGetMonthlySalesSummary(params);
      case "getdailycashsummary":
        return handleGetDailyCashSummary(params);
      case "getautoclosetriggerstatus":
        return handleGetAutoCloseTriggerStatus();
      case "getcustomerpayables":
        return handleGetCustomerPayables(params);
      case "fixdoublechargedbills":
      case "previewdoublechargedbills":
        // GET defaults to dry-run preview
        params.dryRun = (op === "fixdoublechargedbills" && params.dryRun !== undefined)
                          ? params.dryRun : "true";
        return handleFixDoubleChargedBills(params);
      case "setinstallmentplan":
        return handleSetInstallmentPlan(params);
      case "getpendingapprovals":
        return handleGetPendingApprovals(params);
      case "getpendingapprovalscount":
        return handleGetPendingApprovalsCount(params);
      case "getmyrequests":
        return handleGetMyRequests(params);
      case "listduplicatemeters":
        return handleListDuplicateMeters(params);
      case "getrequestresult":
        return handleGetRequestResult(params);
      case "previewlatepenalty":
        return handlePreviewLatePenalty(params);
      case "getpromos":
        return handleGetPromos(params);
      case "":
        return getCustomerList();
      default:
        return jsonResponse({ ok: false, error: "Unknown GET op: " + op });
    }
  } catch (ex) {
    return jsonResponse({ ok: false, error: ex.toString() });
  }
}

// ============================================================
// CORS-friendly result polling
// Browsers block reading the POST response cross-origin because Apps Script
// redirects to script.googleusercontent.com. The client sends POSTs in
// mode: 'no-cors' (fire-and-forget) and then GETs the cached result here.
// ============================================================

function cacheClientRequestResult_(clientReqId, textOutput) {
  if (!clientReqId) return;
  try {
    var content = (textOutput && typeof textOutput.getContent === "function")
      ? textOutput.getContent()
      : "";
    if (!content) return;
    // CacheService values max out at 100 KB; truncate defensively.
    if (content.length > 95000) content = content.slice(0, 95000);
    CacheService.getScriptCache().put("clientReq:" + clientReqId, content, 600);
  } catch (_) { /* ignore caching failures — the response still got returned */ }
}

function handleGetRequestResult(params) {
  var clientReqId = String((params && (params.clientReqId || params.ClientReqId)) || "").trim();
  if (!clientReqId) return jsonResponse({ ok: false, error: "clientReqId required" });
  var cached = CacheService.getScriptCache().get("clientReq:" + clientReqId);
  if (!cached) return jsonResponse({ ok: false, pending: true, error: "Result not ready" });
  // Pass the cached JSON through verbatim so structure matches the original response.
  return ContentService
    .createTextOutput(cached)
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================
// ROUTING — doPost
// ============================================================

function doPost(e) {
  // Wrapper: dispatch, then cache the response under clientReqId so the client
  // can retrieve it via doGet ?op=getrequestresult&clientReqId=... (works
  // around Apps Script's cross-origin POST redirect blocking response reads).
  var clientReqId = "";
  var result;
  try {
    var body = parseRequestBody(e);
    clientReqId = String((body && (body.clientReqId || body.ClientReqId)) || "").trim();
    result = doPostDispatch_(e, body);
  } catch (ex) {
    result = jsonResponse({ ok: false, error: "doPost crash: " + ex.toString() });
  }
  if (clientReqId) cacheClientRequestResult_(clientReqId, result);
  return result;
}

function doPostDispatch_(e, body) {
  var action = (body.action || body.op || "").toString().trim().toLowerCase();

  // Also check URL param in case of form-hybrid post
  if (!action && e && e.parameter) {
    action = (e.parameter.op || e.parameter.action || "").toString().trim().toLowerCase();
  }

  // Role-based access check (Phase 1)
  var postPolicy = checkRolePolicy_(action, body);
  if (!postPolicy.ok) return jsonResponse({ ok: false, error: postPolicy.error });

  // Phase 3 approval queue: when a specialist calls a queue-able op, write
  // it to PendingApprovals instead of executing. Admin/manager calls bypass
  // the queue (they're trusted approvers).
  if (postPolicy.role === ROLE_SPECIALIST && QUEUE_REVIEW_OPS[action]) {
    var requester = String((body && body.CallerEmail) || "").trim();
    return jsonResponse(queueApprovalRequest_(action, body, requester));
  }

  try {
    switch (action) {
      case "addreading":
        return handleAddReading(body);
      case "addbill":
        return handleAddBill(body);
      case "savewebsale":
      case "savepos":
        return handleSaveWebSale(e, body);
      case "markbillingpaid":
      case "markbillingstatus":
        return handleMarkBillingStatus(body);
      case "updatecustomer":
      case "update":
        return handleUpdateCustomer(body);
      case "updateapplicationstatus":
        return handleUpdateApplicationStatus(body);
      case "updatecustomercategory":
        return handleUpdateCustomerCategory(body);
      case "updatecustomerstatus":
        // Legacy alias — dispatches to one of the two new handlers based on payload.
        return handleUpdateCustomerStatus(body);
      case "releasemeter":
        return handleReleaseMeter(body);
      case "migrateregulartoapproved":
        return handleMigrateRegularToApproved(body);
      case "migrateoldcustomers":
        return handleMigrateOldCustomers(body);
      case "migrateoldreadings":
        return handleMigrateOldReadings(body);
      case "migrateoldbilling":
        return handleMigrateOldBilling(body);
      case "deduplicatecustomers":
        return handleDeduplicateCustomers(body);
      case "fuzzydeduplicatecustomers":
        return handleFuzzyDeduplicateCustomers(body);
      case "approverequest":
        return handleApproveRequest(body);
      case "bulkapproverequest":
        return handleBulkApproveRequests(body);
      case "rejectrequest":
        return handleRejectRequest(body);
      case "addcustomer":
      case "create":
        return handleAddCustomer(body);
      case "deletecustomer":
        return handleDeleteCustomer(body);
      case "savemisccollection":
        return handleSaveMiscCollection(body);
      case "savedailycashsummary":
        return handleSaveDailyCashSummary(body);
      case "setupautoclosetrigger":
        return handleSetupAutoCloseTrigger();
      case "removeautoclosetrigger":
        return handleRemoveAutoCloseTrigger();
      case "addapplication":
        return handleAddApplication(body);
      case "applypaymenttopayable":
        return handleApplyPaymentToPayable(body);
      case "addpromo":
        return handleAddPromo(body);
      case "updatepromo":
        return handleUpdatePromo(body);
      case "deletepromo":
        return handleDeletePromo(body);
      case "togglepromo":
        return handleTogglePromo(body);
      case "applypromobackfill":
        return handleApplyPromoBackfill(body);
      case "removepromofrombill":
        return handleRemovePromoFromBill(body);
      case "processpriorityorder":
        return handleProcessPriorityOrder(body);
      case "previewpriorityorder":
        return handlePreviewPriorityOrder(body);
      case "fixdoublechargedbills":
        return handleFixDoubleChargedBills(body);
      case "setinstallmentplan":
        return handleSetInstallmentPlan(body);
      default:
        return jsonResponse({ ok: false, error: "Unknown POST action: " + action });
    }
  } catch (ex) {
    return jsonResponse({ ok: false, error: ex.toString() });
  }
}

// ============================================================
// AUTH — handleLogin
// ============================================================

function handleLogin(params) {
  // Accept email (web portal) or username (legacy fallback)
  var email    = (params.email    || params.username || params.user || params.Username || "").toString().trim();
  var password = (params.password || params.pass     || params.Password              || "").toString().trim();

  if (!email || !password) {
    return jsonResponse({ ok: false, success: false, error: "Email and password required" });
  }

  try {
    var sheet = getUsersSheet();
    var data  = sheet.getDataRange().getValues();
    if (data.length <= 1) return jsonResponse({ ok: false, success: false, error: "No user accounts configured" });

    var h = getHeaderMap(data[0]);

    // Users sheet headers: email, password, FirstName, MiddleInitial, Address, Accessibility
    var iEmail         = firstDefined(h, ["email", "Email", "username", "Username", "user", "User"]);
    var iPass          = firstDefined(h, ["password", "Password", "pass", "Pass"]);
    var iFirstName     = firstDefined(h, ["FirstName", "Firstname", "firstName", "First Name", "first_name"]);
    var iMiddleInitial = firstDefined(h, ["MiddleInitial", "middleInitial", "Middle Initial", "MI"]);
    var iAddress       = firstDefined(h, ["Address", "address"]);
    var iAccessibility = firstDefined(h, ["Accessibility", "accessibility", "Designation", "designation", "role", "Role", "userType", "UserType"]);

    for (var i = 1; i < data.length; i++) {
      var row      = data[i];
      var rowEmail = iEmail >= 0 ? row[iEmail].toString().trim() : "";
      var rowPass  = iPass  >= 0 ? row[iPass].toString().trim()  : "";

      if (rowEmail.toLowerCase() === email.toLowerCase() && rowPass === password) {
        var firstName     = iFirstName     >= 0 ? row[iFirstName].toString().trim()     : "";
        var middleInitial = iMiddleInitial >= 0 ? row[iMiddleInitial].toString().trim() : "";
        var address       = iAddress       >= 0 ? row[iAddress].toString().trim()       : "";
        var accessibilityRaw = iAccessibility >= 0 ? row[iAccessibility].toString().trim() : "";
        var role = normalizeRole_(accessibilityRaw) || ROLE_CASHIER;

        var displayName = firstName;
        if (middleInitial) displayName += " " + middleInitial;
        displayName = displayName.trim() || rowEmail;

        return jsonResponse({
          ok:            true,
          success:       true,
          message:       "Login successful",
          email:         rowEmail,
          firstName:     firstName,
          FirstName:     firstName,
          middleInitial: middleInitial,
          MiddleInitial: middleInitial,
          address:       address,
          Address:       address,
          accessibility: role,
          Accessibility: role,
          role:          role,
          fullName:      displayName,
          name:          displayName
        });
      }
    }
  } catch (ex) {
    return jsonResponse({ ok: false, success: false, error: "Login error: " + ex.message });
  }

  return jsonResponse({ ok: false, success: false, error: "Invalid email or password" });
}

// ============================================================
// APP CONTROL — reads from AppControl sheet
// ============================================================

function handleAppControl(params) {
  var deviceId    = (params.deviceId    || params.DeviceID    || "").toString().trim();
  var versionCode = parseInt(params.versionCode || params.VersionCode || "0", 10) || 0;

  try {
    var sheet = getAppControlSheet();
    if (!sheet || sheet.getLastRow() <= 1) throw new Error("no data");

    var data = sheet.getDataRange().getValues();
    var h    = getHeaderMap(data[0]);

    // Supports the AppControl sheet layout:
    //   Key                  | Value
    //   status               | ACTIVE
    //   latestVersionCode    | 23
    //   minSupportedVersionCode | 23
    //   apkUrl               | https://...
    //   graceDays            | 7
    if (h["Key"] !== undefined && h["Value"] !== undefined) {
      var kv = {};
      for (var r = 1; r < data.length; r++) {
        var key = (data[r][h["Key"]] || "").toString().trim();
        if (!key) continue;
        kv[key] = (data[r][h["Value"]] || "").toString().trim();
      }

      function val(names, def) {
        for (var n = 0; n < names.length; n++) {
          if (kv[names[n]] !== undefined && kv[names[n]] !== "") return kv[names[n]];
        }
        return def;
      }

      return jsonResponse({
        status:                  val(["status", "Status"], "ACTIVE").toUpperCase(),
        message:                 val(["message", "Message"], ""),
        latestVersionCode:       parseInt(val(["latestVersionCode", "LatestVersionCode"], versionCode), 10) || versionCode,
        minSupportedVersionCode: parseInt(val(["minSupportedVersionCode", "MinVersionCode"], versionCode), 10) || versionCode,
        apkUrl:                  val(["apkUrl", "ApkUrl", "apkURL"], ""),
        graceDays:               parseInt(val(["graceDays", "GraceDays"], "7"), 10) || 7
      });
    }

    // Existing table format is still supported:
    // status | message | latestVersionCode | minSupportedVersionCode | apkUrl | graceDays | DeviceID
    var row = data[1];
    if (deviceId && h["DeviceID"] !== undefined) {
      for (var i = 1; i < data.length; i++) {
        if (data[i][h["DeviceID"]].toString().trim() === deviceId) { row = data[i]; break; }
      }
    }

    function col(names, def) {
      for (var k = 0; k < names.length; k++) {
        if (h[names[k]] !== undefined) return row[h[names[k]]].toString().trim() || def;
      }
      return def;
    }

    return jsonResponse({
      status:                  col(["status", "Status"], "ACTIVE").toUpperCase(),
      message:                 col(["message", "Message"], ""),
      latestVersionCode:       parseInt(col(["latestVersionCode", "LatestVersionCode"], versionCode), 10) || versionCode,
      minSupportedVersionCode: parseInt(col(["minSupportedVersionCode", "MinVersionCode"], versionCode), 10) || versionCode,
      apkUrl:                  col(["apkUrl", "ApkUrl", "apkURL"], ""),
      graceDays:               parseInt(col(["graceDays", "GraceDays"], "7"), 10) || 7
    });
  } catch (ex) {
    return jsonResponse({
      status: "ACTIVE", message: "",
      latestVersionCode: versionCode, minSupportedVersionCode: versionCode,
      apkUrl: "", graceDays: 7
    });
  }
}

// ============================================================
// CUSTOMERS
// Adds Android compatibility aliases:
//   Customer  = CustomerName
//   Type      = AccountType
//   Status    = AccountStatus
// ============================================================

function getCustomerList() {
  var sheet = getCustomerSheet();
  var data  = sheet.getDataRange().getValues();
  if (data.length <= 1) {
    return ContentService.createTextOutput("[]").setMimeType(ContentService.MimeType.JSON);
  }

  var headers = data[0];
  var rows    = [];
  for (var i = 1; i < data.length; i++) {
    var obj = rowToObject(headers, data[i]);
    addCustomerAliases(obj);
    rows.push(obj);
  }
  return ContentService.createTextOutput(JSON.stringify(rows)).setMimeType(ContentService.MimeType.JSON);
}

function handleSearchCustomer(params) {
  var query = (params.query || params.AccountNo || params.CustomerName || params.MeterNo || "")
              .toString().trim().toLowerCase();
  if (!query) return jsonResponse({ ok: false, error: "Search query required" });

  var sheet = getCustomerSheet();
  var data  = sheet.getDataRange().getValues();
  var results = [];

  for (var i = 1; i < data.length; i++) {
    for (var j = 0; j < data[i].length; j++) {
      if (data[i][j].toString().toLowerCase().indexOf(query) >= 0) {
        var obj = rowToObject(data[0], data[i]);
        addCustomerAliases(obj);
        results.push(obj);
        break;
      }
    }
  }
  return jsonResponse({ ok: true, success: true, data: results });
}

function handleGetRowByMeterNo(params) {
  var raw     = (params.MeterNo || params.meterNo || "").toString().trim();
  var meterNo = raw.replace(/[^0-9]/g, "");
  if (!meterNo && !raw) return jsonResponse({ ok: false, error: "MeterNo required" });

  var sheet   = getCustomerSheet();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return jsonResponse({ ok: false, success: false, error: "No customer found for MeterNo " + raw });

  var headers = readHeaders_(sheet);
  var iMeterNo = -1;
  for (var j = 0; j < headers.length; j++) {
    if (headers[j].toString().trim() === "MeterNo") { iMeterNo = j; break; }
  }
  if (iMeterNo === -1) return jsonResponse({ ok: false, error: "MeterNo column not found in " + SHEET_CUSTOMERS });

  // Scan the MeterNo column only (one column instead of the entire sheet).
  // Preserves the original tolerant comparison: cell-digits === input-digits
  // OR cell-as-stored === input-as-stored.
  var meterCol = sheet.getRange(2, iMeterNo + 1, lastRow - 1, 1).getValues();
  var target = meterNo || raw;
  var foundRow = -1;
  for (var i = 0; i < meterCol.length; i++) {
    var cell = String(meterCol[i][0] == null ? "" : meterCol[i][0]).trim();
    var cellDigits = cell.replace(/[^0-9]/g, "");
    if (cellDigits === target || cell === raw) {
      foundRow = i + 2;
      break;
    }
  }
  if (foundRow < 0) return jsonResponse({ ok: false, success: false, error: "No customer found for MeterNo " + raw });

  var rowData = sheet.getRange(foundRow, 1, 1, headers.length).getValues()[0];
  var obj = rowToObject(headers, rowData);
  addCustomerAliases(obj);
  return jsonResponse({ ok: true, success: true, row: obj });
}

function handleUpdateCustomer(body) {
  var accountNo = (body.AccountNo || "").toString().trim();
  if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo required" });

  // Copy field aliases → actual CustomerDetails column names (only if not already set)
  if (!body.CustomerName && (body.Customer || body.CustomerId))
    body.CustomerName = String(body.Customer || body.CustomerId || "").trim();
  if (!body.AccountType && body.Type)
    body.AccountType = String(body.Type || "").trim();
  if (!body.AccountStatus && body.Status)
    body.AccountStatus = String(body.Status || "").trim();

  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var headers = data[0];
  var iAccNo  = -1;

  for (var c = 0; c < headers.length; c++) {
    if (headers[c].toString().trim() === "AccountNo") { iAccNo = c; break; }
  }
  if (iAccNo === -1) return jsonResponse({ ok: false, error: "AccountNo column not found" });

  for (var i = 1; i < data.length; i++) {
    if (data[i][iAccNo].toString().trim() === accountNo) {
      // Auto-fill ConnectionDate when activating a customer that has none
      var newStatus = String(body.AccountStatus || "").trim();
      if (newStatus.toLowerCase() === CUSTOMER_STATUS_ACTIVE.toLowerCase()) {
        var iConn = -1;
        for (var k = 0; k < headers.length; k++) {
          if (headers[k].toString().trim() === "ConnectionDate") { iConn = k; break; }
        }
        if (iConn >= 0 && !String(data[i][iConn] || "").trim()) {
          body.ConnectionDate = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
        }
      }

      for (var j = 0; j < headers.length; j++) {
        var col = headers[j].toString().trim();
        if (col && body[col] !== undefined) {
          sheet.getRange(i + 1, j + 1).setValue(body[col]);
        }
      }
      return jsonResponse({ ok: true, success: true, message: "Customer updated", row: i + 1 });
    }
  }
  return jsonResponse({ ok: false, success: false, error: "Customer not found: " + accountNo });
}

// Normalize legacy "REGULAR" account status to "Approved" for transition logic.
// Existing rows have AccountStatus = "REGULAR" from before the refactor.
function normalizeAccountStatus_(value) {
  var s = String(value || "").trim();
  if (!s) return "";
  if (s.toUpperCase() === "REGULAR") return "Approved";
  return s;
}

function locateCustomerRow_(accountNo) {
  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var headers = data[0];
  var idx = { sheet: sheet, data: data, headers: headers, rowIdx: -1,
              iAccNo: -1, iStatus: -1, iCategory: -1, iConn: -1, iCustomer: -1 };

  for (var c = 0; c < headers.length; c++) {
    var h = String(headers[c]).trim();
    if (h === "AccountNo")        idx.iAccNo    = c;
    if (h === "AccountStatus")    idx.iStatus   = c;
    if (h === "AccountCategory")  idx.iCategory = c;
    if (h === "ConnectionDate")   idx.iConn     = c;
    if ((h === "CustomerName" || h === "Customer") && idx.iCustomer === -1) idx.iCustomer = c;
  }
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][idx.iAccNo]).trim() === accountNo) { idx.rowIdx = i; break; }
  }
  return idx;
}

// ============================================================
// AXIS 1 — AccountStatus (application/approval lifecycle)
// ============================================================
function handleUpdateApplicationStatus(body) {
  var accountNo  = String(body.AccountNo  || "").trim();
  var newStatus  = String(body.NewStatus  || "").trim();
  var reason     = String(body.Reason     || "").trim();
  var changedBy  = String(body.ChangedBy  || "").trim();
  var customerId = String(body.CustomerId || "").trim();

  if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo required" });
  if (!newStatus) return jsonResponse({ ok: false, error: "NewStatus required" });
  if (!reason)    return jsonResponse({ ok: false, error: "Reason required" });
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required" });

  var idx = locateCustomerRow_(accountNo);
  if (idx.iAccNo === -1)  return jsonResponse({ ok: false, error: "AccountNo column not found" });
  if (idx.iStatus === -1) return jsonResponse({ ok: false, error: "AccountStatus column not found" });
  if (idx.rowIdx === -1)  return jsonResponse({ ok: false, error: "Customer not found: " + accountNo });

  var fromRaw      = String(idx.data[idx.rowIdx][idx.iStatus] || "").trim();
  var fromStatus   = normalizeAccountStatus_(fromRaw) || "Pending";
  var allowed      = ALLOWED_APPLICATION_STATUS_TRANSITIONS[fromStatus.toUpperCase()] || [];
  var allowedUpper = allowed.map(function(s) { return s.toUpperCase(); });

  if (allowedUpper.indexOf(newStatus.toUpperCase()) === -1) {
    return jsonResponse({
      ok: false,
      error: "Application-status transition not allowed: " + fromStatus + " -> " + newStatus
             + ". Allowed: " + (allowed.length ? allowed.join(", ") : "(none — terminal state)")
    });
  }

  // Write AccountStatus
  idx.sheet.getRange(idx.rowIdx + 1, idx.iStatus + 1).setValue(newStatus);

  // On Pending → Approved: auto-set AccountCategory = Active and stamp ConnectionDate
  var sideEffects = {};
  if (newStatus.toUpperCase() === "APPROVED") {
    if (idx.iCategory !== -1) {
      var existingCategory = String(idx.data[idx.rowIdx][idx.iCategory] || "").trim();
      if (!existingCategory) {
        idx.sheet.getRange(idx.rowIdx + 1, idx.iCategory + 1).setValue("Active");
        sideEffects.AccountCategory = "Active";
      }
    }
    if (idx.iConn !== -1) {
      var existingDate = String(idx.data[idx.rowIdx][idx.iConn] || "").trim();
      if (!existingDate) {
        var today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
        idx.sheet.getRange(idx.rowIdx + 1, idx.iConn + 1).setValue(today);
        sideEffects.ConnectionDate = today;
      }
    }
  }

  if (!customerId && idx.iCustomer !== -1) {
    customerId = String(idx.data[idx.rowIdx][idx.iCustomer] || "").trim();
  }

  appendStatusHistoryRow_({
    accountNo:  accountNo,
    customerId: customerId,
    axis:       "APPLICATION",
    fromStatus: fromStatus,
    toStatus:   newStatus,
    reason:     reason,
    changedBy:  changedBy
  });

  return jsonResponse({
    ok: true, success: true, message: "Application status updated",
    row: idx.rowIdx + 1, axis: "APPLICATION",
    fromStatus: fromStatus, toStatus: newStatus, sideEffects: sideEffects
  });
}

// ============================================================
// AXIS 2 — AccountCategory (operational lifecycle, post-approval)
// ============================================================
function handleUpdateCustomerCategory(body) {
  var accountNo   = String(body.AccountNo   || "").trim();
  var newCategory = String(body.NewCategory || body.NewStatus || "").trim();
  var reason      = String(body.Reason      || "").trim();
  var changedBy   = String(body.ChangedBy   || "").trim();
  var customerId  = String(body.CustomerId  || "").trim();

  if (!accountNo)   return jsonResponse({ ok: false, error: "AccountNo required" });
  if (!newCategory) return jsonResponse({ ok: false, error: "NewCategory required" });
  if (!reason)      return jsonResponse({ ok: false, error: "Reason required" });
  if (!changedBy)   return jsonResponse({ ok: false, error: "ChangedBy required" });

  var idx = locateCustomerRow_(accountNo);
  if (idx.iAccNo === -1)    return jsonResponse({ ok: false, error: "AccountNo column not found" });
  if (idx.iCategory === -1) return jsonResponse({ ok: false, error: "AccountCategory column not found" });
  if (idx.rowIdx === -1)    return jsonResponse({ ok: false, error: "Customer not found: " + accountNo });

  // Category changes only allowed when application status is Approved.
  var appStatus = normalizeAccountStatus_(idx.iStatus !== -1 ? idx.data[idx.rowIdx][idx.iStatus] : "");
  if (appStatus.toUpperCase() !== "APPROVED") {
    return jsonResponse({
      ok: false,
      error: "Category changes are only allowed on Approved accounts. Current AccountStatus: " + (appStatus || "(blank)")
    });
  }

  var fromCategory = String(idx.data[idx.rowIdx][idx.iCategory] || "Active").trim() || "Active";
  var allowed      = ALLOWED_CATEGORY_TRANSITIONS[fromCategory.toUpperCase()] || [];
  var allowedUpper = allowed.map(function(s) { return s.toUpperCase(); });

  if (allowedUpper.indexOf(newCategory.toUpperCase()) === -1) {
    return jsonResponse({
      ok: false,
      error: "Category transition not allowed: " + fromCategory + " -> " + newCategory
             + ". Allowed: " + (allowed.length ? allowed.join(", ") : "(none)")
    });
  }

  idx.sheet.getRange(idx.rowIdx + 1, idx.iCategory + 1).setValue(newCategory);

  if (!customerId && idx.iCustomer !== -1) {
    customerId = String(idx.data[idx.rowIdx][idx.iCustomer] || "").trim();
  }

  appendStatusHistoryRow_({
    accountNo:  accountNo,
    customerId: customerId,
    axis:       "CATEGORY",
    fromStatus: fromCategory,
    toStatus:   newCategory,
    reason:     reason,
    changedBy:  changedBy
  });

  return jsonResponse({
    ok: true, success: true, message: "Account category updated",
    row: idx.rowIdx + 1, axis: "CATEGORY",
    fromStatus: fromCategory, toStatus: newCategory
  });
}

function handleReleaseMeter(body) {
  var accountNo  = String(body.AccountNo  || "").trim();
  var reason     = String(body.Reason     || "").trim();
  var changedBy  = String(body.ChangedBy  || "").trim();
  var customerId = String(body.CustomerId || "").trim();

  if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo required" });
  if (!reason)    return jsonResponse({ ok: false, error: "Reason required" });
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required" });

  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var headers = data[0];

  var iAccNo = -1, iStatus = -1, iCategory = -1, iMeter = -1, iOrigMeter = -1, iCustomer = -1;
  for (var c = 0; c < headers.length; c++) {
    var h = String(headers[c]).trim();
    if (h === "AccountNo")                                       iAccNo    = c;
    if (h === "AccountStatus")                                   iStatus   = c;
    if (h === "AccountCategory")                                 iCategory = c;
    if (h === "MeterNo" || h === "Meter No" || h === "Meter")   iMeter    = c;
    if (h === "OriginalMeterNo")                                 iOrigMeter = c;
    if ((h === "CustomerName" || h === "Customer") && iCustomer === -1) iCustomer = c;
  }

  if (iAccNo === -1) return jsonResponse({ ok: false, error: "AccountNo column not found" });
  if (iMeter === -1) return jsonResponse({ ok: false, error: "MeterNo column not found" });

  var rowIdx = -1;
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][iAccNo]).trim() === accountNo) { rowIdx = i; break; }
  }
  if (rowIdx === -1) return jsonResponse({ ok: false, error: "Customer not found: " + accountNo });

  var appStatus = iStatus !== -1 ? String(data[rowIdx][iStatus] || "").trim().toUpperCase() : "";
  if (appStatus !== "APPROVED") {
    return jsonResponse({ ok: false, error: "Release Meter is only allowed on Approved accounts. Current AccountStatus: " + (appStatus || "(blank)") });
  }
  var category = iCategory !== -1 ? String(data[rowIdx][iCategory] || "").trim().toUpperCase() : "";
  if (category !== "DISCONNECTED") {
    return jsonResponse({ ok: false, error: "Release Meter is only allowed on Disconnected accounts. Current category: " + (category || "(blank)") });
  }

  var currentMeter = String(data[rowIdx][iMeter] || "").trim();
  if (!currentMeter) {
    return jsonResponse({ ok: false, error: "This account has no active MeterNo to release." });
  }

  // Create OriginalMeterNo column on first use
  if (iOrigMeter === -1) {
    iOrigMeter = headers.length;
    sheet.getRange(1, iOrigMeter + 1).setValue("OriginalMeterNo");
  }

  sheet.getRange(rowIdx + 1, iOrigMeter + 1).setValue(currentMeter);
  sheet.getRange(rowIdx + 1, iMeter + 1).setValue("");

  if (!customerId && iCustomer !== -1) {
    customerId = String(data[rowIdx][iCustomer] || "").trim();
  }

  appendStatusHistoryRow_({
    accountNo:  accountNo,
    customerId: customerId,
    axis:       "METER_RELEASED",
    fromStatus: currentMeter,
    toStatus:   "",
    reason:     reason,
    changedBy:  changedBy
  });

  return jsonResponse({
    ok: true, success: true,
    message: "Meter " + currentMeter + " released. It can now be assigned to a new applicant.",
    releasedMeter: currentMeter
  });
}

// Legacy dispatcher kept for clients still posting `updatecustomerstatus`.
// Routes to the right handler based on whether the incoming value looks like
// an application status (Pending/Approved/...) or a category (Active/...).
function handleUpdateCustomerStatus(body) {
  var nv = String(body.NewStatus || body.NewCategory || "").trim().toUpperCase();
  var appSet = { "PENDING":1, "APPROVED":1, "REJECTED":1, "CANCELLED":1 };
  if (appSet[nv]) return handleUpdateApplicationStatus(body);
  return handleUpdateCustomerCategory(body);
}

function getOrCreateStatusHistorySheet_() {
  var ss = getSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_STATUS_HISTORY);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_STATUS_HISTORY);
    sheet.appendRow(STATUS_HISTORY_HEADERS);
    sheet.setFrozenRows(1);
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(STATUS_HISTORY_HEADERS);
    sheet.setFrozenRows(1);
    return sheet;
  }
  // Migrate from the Phase 3 schema (no Axis column) to the two-axis schema:
  // insert an "Axis" header between "CustomerId" and "FromStatus" if missing.
  var firstRow = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var hasAxis  = firstRow.some(function(h) { return String(h).trim().toLowerCase() === "axis"; });
  if (!hasAxis) {
    sheet.insertColumnAfter(3);                     // after CustomerId
    sheet.getRange(1, 4).setValue("Axis");
    // Existing pre-migration rows are application-status changes by definition.
    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var existingAxes = [];
      for (var r = 0; r < lastRow - 1; r++) existingAxes.push(["APPLICATION"]);
      sheet.getRange(2, 4, existingAxes.length, 1).setValues(existingAxes);
    }
  }
  return sheet;
}

function appendStatusHistoryRow_(entry) {
  var sheet = getOrCreateStatusHistorySheet_();
  var tz    = Session.getScriptTimeZone();
  var stamp = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
  sheet.appendRow([
    stamp,
    entry.accountNo  || "",
    entry.customerId || "",
    entry.axis       || "APPLICATION",
    entry.fromStatus || "",
    entry.toStatus   || "",
    entry.reason     || "",
    entry.changedBy  || ""
  ]);
}

// ============================================================
// One-time migration: REGULAR  ->  Approved (admin only).
// Run from the front-end after deploying the two-axis refactor.
// Returns counts so the admin can verify the sweep.
// ============================================================
function handleMigrateRegularToApproved(body) {
  var changedBy = String((body && body.ChangedBy) || (body && body.CallerEmail) || "").trim();
  if (!changedBy) {
    return jsonResponse({ ok: false, error: "ChangedBy required for audit log." });
  }

  var idx = locateCustomerRow_("__sentinel__");  // grabs sheet + column indexes regardless of row match
  var sheet  = idx.sheet;
  var data   = idx.data;
  var iStatus = idx.iStatus;
  var iCategory = idx.iCategory;

  if (iStatus === -1) return jsonResponse({ ok: false, error: "AccountStatus column not found" });

  var rowsTouched   = 0;
  var rowsCategorized = 0;
  var updates       = [];
  var categoryUpdates = [];

  for (var i = 1; i < data.length; i++) {
    var current = String(data[i][iStatus] || "").trim();
    if (current.toUpperCase() === "REGULAR") {
      updates.push({ row: i + 1, value: "Approved" });
      rowsTouched++;
    }
    // If AccountCategory is blank on an existing (REGULAR or ACTIVE) row, default to "Active"
    if (iCategory !== -1) {
      var cat = String(data[i][iCategory] || "").trim();
      if (!cat) {
        categoryUpdates.push({ row: i + 1, value: "Active" });
        rowsCategorized++;
      }
    }
  }

  // Batch the writes
  updates.forEach(function(u) {
    sheet.getRange(u.row, iStatus + 1).setValue(u.value);
  });
  categoryUpdates.forEach(function(u) {
    sheet.getRange(u.row, iCategory + 1).setValue(u.value);
  });

  // Log a single summary row in StatusHistory rather than spamming one per customer
  appendStatusHistoryRow_({
    accountNo:  "(bulk migration)",
    customerId: "",
    axis:       "MIGRATION",
    fromStatus: "REGULAR",
    toStatus:   "Approved",
    reason:     "One-time migration: " + rowsTouched + " status rows + " + rowsCategorized + " blank-category rows.",
    changedBy:  changedBy
  });

  return jsonResponse({
    ok: true, success: true,
    message: "Migration complete.",
    rowsStatusMigrated: rowsTouched,
    rowsCategoryDefaulted: rowsCategorized
  });
}

// ============================================================
// One-time migration: import old database's Customerdetails into the new
// two-axis schema. Skips AccountNo rows that already exist. Admin only.
// Body params:
//   OldSpreadsheetId  (required) — the source spreadsheet ID
//   OldSheetName      (optional) — defaults to "Customerdetails"
//   ChangedBy         (required) — admin email for audit log
// ============================================================
function translateOldStatus_(oldStatus) {
  var s = String(oldStatus || "").trim().toLowerCase();
  if (!s || s === "pending")              return { status: "Pending",   category: "" };
  if (s === "cancelled" || s === "canceled") return { status: "Cancelled", category: "" };
  if (s === "rejected")                   return { status: "Rejected",  category: "" };
  if (s === "inactive")                   return { status: "Approved",  category: "Inactive" };
  if (s === "disconnected")               return { status: "Approved",  category: "Disconnected" };
  if (s === "temporary disconnected" || s === "temporarily disconnected" || s === "temp disconnected")
                                          return { status: "Approved",  category: "Temporary Disconnected" };
  // "Active - NEW", "Active", "active", or anything else falls through to active.
  return { status: "Approved", category: "Active" };
}

// Normalize "2026-4" / "2026-04" / Date objects into canonical "YYYY-MM".
function normalizeBillingMonth_(value) {
  if (value === null || value === undefined || value === "") return "";
  if (value instanceof Date && !isNaN(value.getTime())) {
    return value.getFullYear() + "-" + ("0" + (value.getMonth() + 1)).slice(-2);
  }
  var s = String(value).trim();
  var m = s.match(/^(\d{4})-(\d{1,2})$/);
  if (m) return m[1] + "-" + ("0" + m[2]).slice(-2);
  try {
    var d = new Date(s);
    if (!isNaN(d.getTime())) {
      return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2);
    }
  } catch (_) {}
  return s;
}

// Extract "YYYY-MM-DD" date part from a Timestamp value.
function readingDateFromTimestamp_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  var s = String(value || "").trim();
  if (!s) return "";
  try {
    var d = new Date(s);
    if (!isNaN(d.getTime())) {
      return Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyy-MM-dd");
    }
  } catch (_) {}
  return "";
}

// ============================================================
// One-time migration: import old database's Readings tab into the new schema.
// Skips:
//   - rows whose AccountNo is missing from current Customerdetails (orphans
//     left behind after dedup)
//   - rows whose (AccountNo, BillingMonth) combo already exists in new sheet
//
// Body params:
//   OldSpreadsheetId (required)
//   OldSheetName     (optional) — defaults to "Readings"
//   ChangedBy        (required) — admin email for audit log
//   DryRun           (optional) — preview without writing
// ============================================================
function handleMigrateOldReadings(body) {
  var oldId     = String((body && (body.OldSpreadsheetId || body.oldSpreadsheetId)) || "").trim();
  var oldName   = String((body && (body.OldSheetName     || body.oldSheetName))     || "Readings").trim();
  var changedBy = String((body && (body.ChangedBy        || body.CallerEmail))      || "").trim();
  var dryRun    = !!(body && (body.DryRun === true || body.DryRun === "true" || body.dryRun === true));

  if (!oldId)     return jsonResponse({ ok: false, error: "OldSpreadsheetId required" });
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required (admin email)" });

  var oldSs, oldSheet;
  try { oldSs = SpreadsheetApp.openById(oldId); }
  catch (ex) { return jsonResponse({ ok: false, error: "Cannot open old spreadsheet: " + ex.message }); }
  oldSheet = oldSs.getSheetByName(oldName);
  if (!oldSheet) return jsonResponse({ ok: false, error: "Sheet not found in old spreadsheet: " + oldName });

  var oldData = oldSheet.getDataRange().getValues();
  if (oldData.length < 2) return jsonResponse({ ok: false, error: "Old Readings sheet has no data rows." });

  var oldHeaders = oldData[0].map(function(h){ return String(h || "").trim(); });
  function oldIdx(name) {
    for (var i = 0; i < oldHeaders.length; i++) {
      if (oldHeaders[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var iTs       = oldIdx("Timestamp");
  var iReader   = oldIdx("Reader");
  var iAcct     = oldIdx("AccountNo");
  var iCust     = oldIdx("Customer");
  var iMeter    = oldIdx("MeterNo");
  var iPrev     = oldIdx("PrevRdg");
  var iPres     = oldIdx("PresRdg");
  var iCons     = oldIdx("Consumption");
  var iBilMo    = oldIdx("BillingMonth");
  if (iAcct === -1)  return jsonResponse({ ok: false, error: "AccountNo column not found in old Readings." });
  if (iMeter === -1) return jsonResponse({ ok: false, error: "MeterNo column not found in old Readings." });

  // Build a Set of valid AccountNos from the current Customerdetails sheet
  // so we can drop orphans (rows whose customer was dedup'd away).
  var custSheet = getCustomerSheet();
  var custData  = custSheet.getDataRange().getValues();
  var custHdr   = custData[0].map(function(h){ return String(h || "").trim(); });
  var cAcctIdx = -1;
  for (var c = 0; c < custHdr.length; c++) {
    if (custHdr[c].toLowerCase() === "accountno") { cAcctIdx = c; break; }
  }
  if (cAcctIdx === -1) return jsonResponse({ ok: false, error: "AccountNo column missing in Customerdetails." });
  var validAccounts = {};
  for (var r = 1; r < custData.length; r++) {
    var a = String(custData[r][cAcctIdx] || "").trim();
    if (a) validAccounts[a.toLowerCase()] = true;
  }

  // Build a Set of existing (AccountNo, BillingMonth) keys in the NEW Readings
  // sheet so we don't re-import rows the user already added.
  var newSheet = getReadingsSheet();
  var newData  = newSheet.getDataRange().getValues();
  var newHdr   = newData[0].map(function(h){ return String(h || "").trim(); });
  function newIdx(name) {
    for (var i = 0; i < newHdr.length; i++) {
      if (newHdr[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var nAcct  = newIdx("AccountNo");
  var nBilMo = newIdx("BillingMonth");
  var nReadingId = newIdx("ReadingID");
  if (nAcct === -1 || nBilMo === -1 || nReadingId === -1) {
    return jsonResponse({ ok: false, error: "Required columns missing in new Readings sheet." });
  }
  var existingKeys = {};
  var highestSeq = 0;
  for (var i = 1; i < newData.length; i++) {
    var ka = String(newData[i][nAcct]  || "").trim();
    var kb = normalizeBillingMonth_(newData[i][nBilMo]);
    if (ka && kb) existingKeys[(ka + "|" + kb).toLowerCase()] = true;
    // Track highest existing RDG-MIGRATED-N so we don't reuse IDs across runs
    var rid = String(newData[i][nReadingId] || "");
    var m = rid.match(/^RDG-MIGRATED-(\d+)$/);
    if (m) highestSeq = Math.max(highestSeq, parseInt(m[1], 10));
  }

  // Build rows to append, aligned to NEW header order so column positions match.
  var rowsToAppend  = [];
  var imported      = 0;
  var orphans       = 0;     // AccountNo not in Customerdetails
  var duplicates    = 0;     // (AccountNo, BillingMonth) already imported
  var skippedBlank  = 0;
  var seq           = highestSeq;
  var sampleSkips   = [];

  for (var i = 1; i < oldData.length; i++) {
    var row = oldData[i];
    var acctNo = String(row[iAcct] || "").trim();
    if (!acctNo) { skippedBlank++; continue; }

    if (!validAccounts[acctNo.toLowerCase()]) {
      orphans++;
      if (sampleSkips.length < 5) sampleSkips.push({ reason: "orphan", account: acctNo });
      continue;
    }

    var bilMo = normalizeBillingMonth_(iBilMo !== -1 ? row[iBilMo] : "");
    var dupKey = (acctNo + "|" + bilMo).toLowerCase();
    if (existingKeys[dupKey]) {
      duplicates++;
      continue;
    }
    existingKeys[dupKey] = true;

    seq++;
    var readingId = "RDG-MIGRATED-" + ("00000" + seq).slice(-5);

    var fields = {
      ReadingID:    readingId,
      Timestamp:    iTs    !== -1 ? row[iTs] : "",
      ReaderID:     iReader !== -1 ? String(row[iReader] || "").trim() : "",
      AccountNo:    acctNo,
      Customer:     iCust  !== -1 ? String(row[iCust] || "").trim() : "",
      MeterNo:      String(row[iMeter] || "").trim(),
      PrevRdg:      iPrev  !== -1 ? row[iPrev] : "",
      PresRdg:      iPres  !== -1 ? row[iPres] : "",
      ReadingDate:  readingDateFromTimestamp_(iTs !== -1 ? row[iTs] : ""),
      Consumption:  iCons  !== -1 ? row[iCons] : "",
      BillingMonth: bilMo,
      DeviceID:     "MIGRATED"
    };

    var built = newHdr.map(function(h){ return (h && fields[h] !== undefined) ? fields[h] : ""; });
    rowsToAppend.push(built);
    imported++;
  }

  if (!dryRun && rowsToAppend.length > 0) {
    var startRow = newSheet.getLastRow() + 1;
    newSheet.getRange(startRow, 1, rowsToAppend.length, newHdr.length).setValues(rowsToAppend);

    appendStatusHistoryRow_({
      accountNo:  "(bulk import readings)",
      customerId: "",
      axis:       "MIGRATION",
      fromStatus: "",
      toStatus:   "Imported",
      reason:     "Imported " + imported + " readings from old database. " +
                  "Orphans: " + orphans + ". Duplicates: " + duplicates + ". Blanks: " + skippedBlank + ".",
      changedBy:  changedBy
    });
  }

  return jsonResponse({
    ok: true, success: true,
    dryRun: dryRun,
    message: dryRun
      ? "DRY RUN: would import " + imported + " readings."
      : "Imported " + imported + " readings from old database.",
    imported:      imported,
    orphans:       orphans,
    duplicates:    duplicates,
    skippedBlank:  skippedBlank,
    sampleSkipped: sampleSkips
  });
}

// Normalize old PaymentStatus values to the new uppercase canonical form.
function normalizePaymentStatus_(value) {
  var s = String(value || "").trim().toUpperCase();
  if (!s) return "UNPAID";
  if (s === "PAID")    return "PAID";
  if (s === "PARTIAL") return "PARTIAL";
  if (s === "UNPAID")  return "UNPAID";
  if (s === "CANCELLED" || s === "CANCELED" || s === "VOID" || s === "VOIDED") return "CANCELLED";
  return s; // anything else — preserve as-is
}

// ============================================================
// One-time migration: import old database's Billing tab into the new schema.
// Skips orphans (AccountNo not in current Customerdetails) and duplicates
// (existing (AccountNo, BillingMonth) on new Billing sheet).
//
// Body params:
//   OldSpreadsheetId (required)
//   OldSheetName     (optional) — defaults to "Billing"
//   ChangedBy        (required) — admin email for audit log
//   DryRun           (optional) — preview without writing
// ============================================================
function handleMigrateOldBilling(body) {
  var oldId     = String((body && (body.OldSpreadsheetId || body.oldSpreadsheetId)) || "").trim();
  var oldName   = String((body && (body.OldSheetName     || body.oldSheetName))     || "Billing").trim();
  var changedBy = String((body && (body.ChangedBy        || body.CallerEmail))      || "").trim();
  var dryRun    = !!(body && (body.DryRun === true || body.DryRun === "true" || body.dryRun === true));

  if (!oldId)     return jsonResponse({ ok: false, error: "OldSpreadsheetId required" });
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required (admin email)" });

  var oldSs, oldSheet;
  try { oldSs = SpreadsheetApp.openById(oldId); }
  catch (ex) { return jsonResponse({ ok: false, error: "Cannot open old spreadsheet: " + ex.message }); }
  oldSheet = oldSs.getSheetByName(oldName);
  if (!oldSheet) return jsonResponse({ ok: false, error: "Sheet not found in old spreadsheet: " + oldName });

  var oldData = oldSheet.getDataRange().getValues();
  if (oldData.length < 2) return jsonResponse({ ok: false, error: "Old Billing sheet has no data rows." });

  var oldHeaders = oldData[0].map(function(h){ return String(h || "").trim(); });
  function oldIdx(name) {
    for (var i = 0; i < oldHeaders.length; i++) {
      if (oldHeaders[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var iTs       = oldIdx("Timestamp");
  var iReader   = oldIdx("Reader");
  var iBilMo    = oldIdx("BillingMonth");
  var iAcct     = oldIdx("AccountNo");
  var iCust     = oldIdx("Customer");
  var iAddr     = oldIdx("Address");
  var iMeter    = oldIdx("MeterNo");
  var iType     = oldIdx("Type");
  var iPrev     = oldIdx("PrevRdg");
  var iPres     = oldIdx("PresRdg");
  var iCons     = oldIdx("Consumption");
  var iCurr     = oldIdx("CurrentAmount");
  var iArr      = oldIdx("Arrears");
  var iSur      = oldIdx("Surcharges");
  var iInst     = oldIdx("Installment");
  var iAdv      = oldIdx("Advances");
  var iDisc     = oldIdx("Discounts");
  var iTotal    = oldIdx("TotalAmount");
  var iStatus   = oldIdx("PaymentStatus");
  var iPaid     = oldIdx("AmountPaid");
  var iBal      = oldIdx("Balance");
  if (iAcct === -1)  return jsonResponse({ ok: false, error: "AccountNo column not found in old Billing." });
  if (iBilMo === -1) return jsonResponse({ ok: false, error: "BillingMonth column not found in old Billing." });

  // Valid AccountNos from current Customerdetails (for orphan filter)
  var custSheet = getCustomerSheet();
  var custData  = custSheet.getDataRange().getValues();
  var custHdr   = custData[0].map(function(h){ return String(h || "").trim(); });
  var cAcctIdx = -1;
  for (var c = 0; c < custHdr.length; c++) {
    if (custHdr[c].toLowerCase() === "accountno") { cAcctIdx = c; break; }
  }
  if (cAcctIdx === -1) return jsonResponse({ ok: false, error: "AccountNo column missing in Customerdetails." });
  var validAccounts = {};
  for (var r = 1; r < custData.length; r++) {
    var a = String(custData[r][cAcctIdx] || "").trim();
    if (a) validAccounts[a.toLowerCase()] = true;
  }

  // Lookup (AccountNo + BillingMonth) -> ReadingID from new Readings sheet
  var rdgSheet = getReadingsSheet();
  var rdgData  = rdgSheet.getDataRange().getValues();
  var rdgHdr   = rdgData[0].map(function(h){ return String(h || "").trim(); });
  function rdgIdx(name) {
    for (var i = 0; i < rdgHdr.length; i++) {
      if (rdgHdr[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var rAcct  = rdgIdx("AccountNo");
  var rBilMo = rdgIdx("BillingMonth");
  var rRid   = rdgIdx("ReadingID");
  var readingIdMap = {};
  if (rAcct !== -1 && rBilMo !== -1 && rRid !== -1) {
    for (var i = 1; i < rdgData.length; i++) {
      var ka = String(rdgData[i][rAcct] || "").trim();
      var kb = normalizeBillingMonth_(rdgData[i][rBilMo]);
      if (ka && kb) readingIdMap[(ka + "|" + kb).toLowerCase()] = rdgData[i][rRid];
    }
  }

  // New Billing sheet + existing dedup keys + highest BILL-MIGRATED-N sequence
  var newSheet = getBillingSheet();
  var newData  = newSheet.getDataRange().getValues();
  var newHdr   = newData[0].map(function(h){ return String(h || "").trim(); });
  function newIdx(name) {
    for (var i = 0; i < newHdr.length; i++) {
      if (newHdr[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var nAcct  = newIdx("AccountNo");
  var nBilMo = newIdx("BillingMonth");
  var nBillId = newIdx("BillID");
  if (nAcct === -1 || nBilMo === -1 || nBillId === -1) {
    return jsonResponse({ ok: false, error: "Required columns missing in new Billing sheet." });
  }
  var existingKeys = {};
  var highestSeq   = 0;
  for (var i = 1; i < newData.length; i++) {
    var ka = String(newData[i][nAcct]  || "").trim();
    var kb = normalizeBillingMonth_(newData[i][nBilMo]);
    if (ka && kb) existingKeys[(ka + "|" + kb).toLowerCase()] = true;
    var bid = String(newData[i][nBillId] || "");
    var m = bid.match(/^BILL-MIGRATED-(\d+)$/);
    if (m) highestSeq = Math.max(highestSeq, parseInt(m[1], 10));
  }

  var rowsToAppend  = [];
  var imported      = 0;
  var orphans       = 0;
  var duplicates    = 0;
  var skippedBlank  = 0;
  var noReadingId   = 0;
  var seq           = highestSeq;
  var sampleSkips   = [];

  for (var i = 1; i < oldData.length; i++) {
    var row = oldData[i];
    var acctNo = String(row[iAcct] || "").trim();
    if (!acctNo) { skippedBlank++; continue; }
    if (!validAccounts[acctNo.toLowerCase()]) {
      orphans++;
      if (sampleSkips.length < 5) sampleSkips.push({ reason: "orphan", account: acctNo });
      continue;
    }

    var bilMo = normalizeBillingMonth_(iBilMo !== -1 ? row[iBilMo] : "");
    if (!bilMo) { skippedBlank++; continue; }

    var dupKey = (acctNo + "|" + bilMo).toLowerCase();
    if (existingKeys[dupKey]) { duplicates++; continue; }
    existingKeys[dupKey] = true;

    seq++;
    var billId = "BILL-MIGRATED-" + ("00000" + seq).slice(-5);
    var readingId = readingIdMap[dupKey] || "";
    if (!readingId) noReadingId++;

    var reader = iReader !== -1 ? String(row[iReader] || "").trim() : "";
    var totalAmt = iTotal !== -1 ? row[iTotal] : "";

    var fields = {
      BillID:               billId,
      Timestamp:            iTs    !== -1 ? row[iTs] : "",
      BillingMonth:         bilMo,
      AccountNo:            acctNo,
      Customer:             iCust  !== -1 ? String(row[iCust]  || "").trim() : "",
      Address:              iAddr  !== -1 ? String(row[iAddr]  || "").trim() : "",
      MeterNo:              iMeter !== -1 ? String(row[iMeter] || "").trim() : "",
      Type:                 iType  !== -1 ? String(row[iType]  || "").trim() : "",
      PrevRdg:              iPrev  !== -1 ? row[iPrev]  : "",
      PresRdg:              iPres  !== -1 ? row[iPres]  : "",
      Consumption:          iCons  !== -1 ? row[iCons]  : "",
      CurrentAmount:        iCurr  !== -1 ? row[iCurr]  : 0,
      Arrears:              iArr   !== -1 ? row[iArr]   : 0,
      Surcharges:           iSur   !== -1 ? row[iSur]   : 0,
      SurchargeWaived:      "NO",
      Installment:          iInst  !== -1 ? row[iInst]  : 0,
      Advances:             iAdv   !== -1 ? row[iAdv]   : 0,
      Discounts:            iDisc  !== -1 ? row[iDisc]  : 0,
      TotalAmountDue:       totalAmt,
      GeneratedBy:          reader,
      Reader:               reader,
      ReaderID:             reader,
      DueDate:              "",
      PeriodFrom:           "",
      PeriodTo:              "",
      DisconnectDate:       "",
      PaymentStatus:        normalizePaymentStatus_(iStatus !== -1 ? row[iStatus] : "UNPAID"),
      AmountPaid:           iPaid !== -1 ? row[iPaid] : 0,
      Balance:              iBal  !== -1 ? row[iBal]  : totalAmt,
      DeviceID:             "MIGRATED",
      ReadingID:            readingId,
      InstallmentBreakdown: ""
    };

    var built = newHdr.map(function(h){ return (h && fields[h] !== undefined) ? fields[h] : ""; });
    rowsToAppend.push(built);
    imported++;
  }

  if (!dryRun && rowsToAppend.length > 0) {
    var startRow = newSheet.getLastRow() + 1;
    newSheet.getRange(startRow, 1, rowsToAppend.length, newHdr.length).setValues(rowsToAppend);

    appendStatusHistoryRow_({
      accountNo:  "(bulk import billing)",
      customerId: "",
      axis:       "MIGRATION",
      fromStatus: "",
      toStatus:   "Imported",
      reason:     "Imported " + imported + " bills from old database. " +
                  "Orphans: " + orphans + ". Duplicates: " + duplicates +
                  ". Blanks: " + skippedBlank + ". Missing ReadingID link: " + noReadingId + ".",
      changedBy:  changedBy
    });
  }

  return jsonResponse({
    ok: true, success: true,
    dryRun: dryRun,
    message: dryRun
      ? "DRY RUN: would import " + imported + " bills."
      : "Imported " + imported + " bills from old database.",
    imported:      imported,
    orphans:       orphans,
    duplicates:    duplicates,
    skippedBlank:  skippedBlank,
    billsWithoutReadingLink: noReadingId,
    sampleSkipped: sampleSkips
  });
}

function handleMigrateOldCustomers(body) {
  var oldId     = String((body && (body.OldSpreadsheetId || body.oldSpreadsheetId)) || "").trim();
  var oldName   = String((body && (body.OldSheetName     || body.oldSheetName))     || "Customerdetails").trim();
  var changedBy = String((body && (body.ChangedBy        || body.CallerEmail))      || "").trim();

  if (!oldId)     return jsonResponse({ ok: false, error: "OldSpreadsheetId required" });
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required (admin email)" });

  // Open the OLD spreadsheet. The deployed user must have read access to it.
  var oldSs, oldSheet;
  try { oldSs    = SpreadsheetApp.openById(oldId); }
  catch (ex) { return jsonResponse({ ok: false, error: "Cannot open old spreadsheet: " + ex.message }); }
  oldSheet = oldSs.getSheetByName(oldName);
  if (!oldSheet) return jsonResponse({ ok: false, error: "Sheet not found in old spreadsheet: " + oldName });

  var oldData = oldSheet.getDataRange().getValues();
  if (oldData.length < 2) return jsonResponse({ ok: false, error: "Old sheet has no data rows." });

  // Build a header→column-index map for the OLD sheet
  var oldHeaders = oldData[0].map(function(h){ return String(h || "").trim(); });
  function oldIdx(name) {
    for (var i = 0; i < oldHeaders.length; i++) {
      if (oldHeaders[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var iAcct  = oldIdx("AccountNo");
  if (iAcct === -1) return jsonResponse({ ok: false, error: "AccountNo column not found in old sheet." });

  var iCust  = oldIdx("Customer");
  var iLast  = oldIdx("LastName");
  var iFirst = oldIdx("FirstName");
  var iMI    = oldIdx("MiddleInitial");
  var iSuf   = oldIdx("Suffix");
  var iAddr  = oldIdx("Address");
  var iTap   = oldIdx("TapstandNo");
  var iMeter = oldIdx("MeterNo");
  var iType  = oldIdx("Type");
  var iStat  = oldIdx("Status");

  // Read the NEW sheet to build a Set of existing AccountNos for dedup
  var newSheet   = getCustomerSheet();
  var newData    = newSheet.getDataRange().getValues();
  var newHeaders = newData[0].map(function(h){ return String(h || "").trim(); });
  function newIdx(name) {
    for (var i = 0; i < newHeaders.length; i++) {
      if (newHeaders[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var nAcct = newIdx("AccountNo");
  if (nAcct === -1) return jsonResponse({ ok: false, error: "AccountNo column missing in new sheet." });

  var existing = {};
  for (var r = 1; r < newData.length; r++) {
    var a = String(newData[r][nAcct] || "").trim();
    if (a) existing[a.toLowerCase()] = true;
  }

  // Build new rows aligned to the NEW sheet's header order so appendRow
  // puts values in the right columns even if the order differs.
  var imported = 0, skipped = 0, errors = 0, sampleSkips = [];
  var rowsToAppend = [];

  for (var i = 1; i < oldData.length; i++) {
    try {
      var row = oldData[i];
      var acctNo = String(row[iAcct] || "").trim();
      if (!acctNo) { skipped++; continue; }
      if (existing[acctNo.toLowerCase()]) {
        skipped++;
        if (sampleSkips.length < 5) sampleSkips.push(acctNo);
        continue;
      }

      var translated = translateOldStatus_(iStat !== -1 ? row[iStat] : "");

      var fields = {
        AccountNo:        acctNo,
        CustomerName:     iCust  !== -1 ? String(row[iCust]  || "").trim() : "",
        Customer:         iCust  !== -1 ? String(row[iCust]  || "").trim() : "",  // alias some schemas use
        LastName:         iLast  !== -1 ? String(row[iLast]  || "").trim() : "",
        FirstName:        iFirst !== -1 ? String(row[iFirst] || "").trim() : "",
        MiddleInitial:    iMI    !== -1 ? String(row[iMI]    || "").trim() : "",
        Suffix:           iSuf   !== -1 ? String(row[iSuf]   || "").trim() : "",
        Address:          iAddr  !== -1 ? String(row[iAddr]  || "").trim() : "",
        TapstandNo:       iTap   !== -1 ? String(row[iTap]   || "").trim() : "",
        MeterNo:          iMeter !== -1 ? String(row[iMeter] || "").trim() : "",
        AccountType:      iType  !== -1 ? String(row[iType]  || "").trim() : "",
        AccountStatus:    translated.status,
        AccountCategory:  translated.category,
        ConnectionDate:   "",
        ContactNo:        "",
        DiscountType:     "None"
      };

      var built = newHeaders.map(function(h) {
        return (h && fields[h] !== undefined) ? fields[h] : "";
      });
      rowsToAppend.push(built);
      existing[acctNo.toLowerCase()] = true;  // dedup within the batch too
      imported++;
    } catch (rowEx) {
      errors++;
      Logger.log("Migration row " + i + " failed: " + rowEx.message);
    }
  }

  // Batch-append all rows at once for speed.
  if (rowsToAppend.length > 0) {
    var startRow = newSheet.getLastRow() + 1;
    newSheet.getRange(startRow, 1, rowsToAppend.length, newHeaders.length)
            .setValues(rowsToAppend);
  }

  // Single audit-log row summarizing the bulk import
  appendStatusHistoryRow_({
    accountNo:  "(bulk import from " + oldId.substring(0, 16) + "…)",
    customerId: "",
    axis:       "MIGRATION",
    fromStatus: "",
    toStatus:   "Imported",
    reason:     "Imported " + imported + " customers from old database. Skipped " + skipped + " duplicates/blanks. Errors: " + errors + ".",
    changedBy:  changedBy
  });

  return jsonResponse({
    ok: true, success: true,
    message: "Imported " + imported + " customers from the old database.",
    imported:     imported,
    skipped:      skipped,
    errors:       errors,
    sampleSkippedAccounts: sampleSkips
  });
}

// ============================================================
// One-time: deduplicate customer rows by MeterNo.
//   - Groups rows by MeterNo (blanks ignored).
//   - If every row in a group has the same normalized customer name,
//     keep the one with the lowest AccountNo and delete the others.
//   - If names differ within a group, leave it alone (might be a
//     legitimate shared/family meter).
//
// Body params:
//   DryRun     (optional) — true to preview without deleting
//   ChangedBy  (required) — admin email for audit log
// ============================================================
function normalizeNameForDedup_(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/[.,]/g, "");
}

function handleDeduplicateCustomers(body) {
  var changedBy = String((body && (body.ChangedBy || body.CallerEmail)) || "").trim();
  var dryRun    = !!(body && (body.DryRun === true || body.DryRun === "true" || body.dryRun === true));
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required (admin email)" });

  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var headers = data[0].map(function(h){ return String(h || "").trim(); });
  function colIdx(name) {
    for (var i = 0; i < headers.length; i++) {
      if (headers[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }

  var iMeter = colIdx("MeterNo");
  var iAcct  = colIdx("AccountNo");
  var iCust  = colIdx("CustomerName");
  if (iCust === -1) iCust = colIdx("Customer");

  if (iMeter === -1) return jsonResponse({ ok: false, error: "MeterNo column not found." });
  if (iAcct  === -1) return jsonResponse({ ok: false, error: "AccountNo column not found." });
  if (iCust  === -1) return jsonResponse({ ok: false, error: "CustomerName/Customer column not found." });

  // Group rows by MeterNo. Skip rows with blank meter.
  var groups = {};
  for (var r = 1; r < data.length; r++) {
    var meter = String(data[r][iMeter] || "").trim();
    if (!meter) continue;
    if (!groups[meter]) groups[meter] = [];
    groups[meter].push({
      rowIdx:    r,                                       // 0-based in data array
      sheetRow:  r + 1,                                   // 1-based for sheet ops
      accountNo: String(data[r][iAcct] || "").trim(),
      name:      normalizeNameForDedup_(data[r][iCust])
    });
  }

  var rowsToDelete  = [];
  var groupsExamined  = 0;
  var groupsRemoved   = 0;
  var groupsLeftAlone = 0;
  var sampleRemovals  = [];
  var sampleSkipped   = [];

  for (var meterNo in groups) {
    var g = groups[meterNo];
    if (g.length < 2) continue;
    groupsExamined++;

    var firstName = g[0].name;
    var allSame   = true;
    for (var k = 1; k < g.length; k++) {
      if (g[k].name !== firstName) { allSame = false; break; }
    }

    if (!allSame) {
      groupsLeftAlone++;
      if (sampleSkipped.length < 8) {
        sampleSkipped.push({
          meter: meterNo,
          accountsAndNames: g.map(function(e){ return e.accountNo + ": " + e.name; })
        });
      }
      continue;
    }

    // Same name across all rows in this meter group — keep lowest AccountNo.
    g.sort(function(a, b){ return a.accountNo.localeCompare(b.accountNo); });
    var keep   = g[0];
    var remove = g.slice(1);
    groupsRemoved++;

    if (sampleRemovals.length < 8) {
      sampleRemovals.push({
        meter:   meterNo,
        kept:    keep.accountNo + " (" + keep.name + ")",
        removed: remove.map(function(e){ return e.accountNo; })
      });
    }

    remove.forEach(function(e){ rowsToDelete.push(e.sheetRow); });
  }

  if (!dryRun && rowsToDelete.length > 0) {
    // Delete bottom-up so row indexes above stay valid.
    rowsToDelete.sort(function(a, b){ return b - a; });
    rowsToDelete.forEach(function(rowNum){ sheet.deleteRow(rowNum); });

    appendStatusHistoryRow_({
      accountNo:  "(bulk dedup)",
      customerId: "",
      axis:       "MIGRATION",
      fromStatus: "",
      toStatus:   "Deduplicated",
      reason:     "Removed " + rowsToDelete.length + " duplicate customer rows across " +
                  groupsRemoved + " meter groups. Left " + groupsLeftAlone +
                  " mixed-name groups alone.",
      changedBy:  changedBy
    });
  }

  return jsonResponse({
    ok: true, success: true,
    dryRun: dryRun,
    message: dryRun
      ? "DRY RUN: would remove " + rowsToDelete.length + " duplicate row(s)."
      : "Removed " + rowsToDelete.length + " duplicate row(s).",
    groupsExamined:        groupsExamined,
    duplicateGroupsRemoved:groupsRemoved,
    groupsLeftAloneMixed:  groupsLeftAlone,
    customersRemoved:      rowsToDelete.length,
    sampleRemovals:        sampleRemovals,
    sampleLeftAlone:       sampleSkipped
  });
}

// ============================================================
// Diagnostic (read-only): list every MeterNo that still has more than one
// customer row, along with the names and the dedup classification so we can
// see why the strict-equality dedup didn't catch them.
//
// Classification per group:
//   "all-same-strict"  — every CustomerName normalizes to the same string
//                        (should have been dedup'd; if seen here it's a bug)
//   "all-same-fuzzy"   — names are similar enough that they're likely the
//                        same person with typos (e.g. "MYRNA" vs "MYRNS")
//   "lastname-match"   — every LastName matches but FirstNames differ; could
//                        be the same family OR a multi-account household
//   "mixed"            — last names differ; treat as a shared meter
//
// Body/Query params:
//   minGroupSize   (optional, default 2) — only return groups of this size+
// ============================================================
function levenshtein_(a, b) {
  a = String(a || ""); b = String(b || "");
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  var prev = [];
  for (var j = 0; j <= b.length; j++) prev[j] = j;
  for (var i = 1; i <= a.length; i++) {
    var curr = [i];
    for (var j = 1; j <= b.length; j++) {
      var cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

function namesAreFuzzyEqual_(a, b, maxDistance) {
  var norm = function(s) {
    return String(s || "").trim().toUpperCase()
                  .replace(/\s+/g, " ").replace(/[.,]/g, "");
  };
  var x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // Tolerate small typos: distance <= maxDistance OR <= 15% of longest length
  var dist = levenshtein_(x, y);
  var tol  = Math.max(maxDistance || 2, Math.floor(Math.max(x.length, y.length) * 0.15));
  return dist <= tol;
}

function classifyMeterGroup_(rows) {
  if (rows.length < 2) return "single";

  // 1) Strict equality on normalized CustomerName
  var firstNorm = normalizeNameForDedup_(rows[0].customerName);
  var allStrict = rows.every(function(r){ return normalizeNameForDedup_(r.customerName) === firstNorm; });
  if (allStrict) return "all-same-strict";

  // 2) Fuzzy equality (catches typos like MYRNA vs MYRNS)
  var allFuzzy = rows.every(function(r){
    return namesAreFuzzyEqual_(r.customerName, rows[0].customerName, 2);
  });
  if (allFuzzy) return "all-same-fuzzy";

  // 3) LastName all the same
  var firstLast = String(rows[0].lastName || "").trim().toUpperCase();
  var allLast   = rows.every(function(r){
    return String(r.lastName || "").trim().toUpperCase() === firstLast;
  });
  if (allLast && firstLast) return "lastname-match";

  return "mixed";
}

// Like handleDeduplicateCustomers, but also catches "all-same-fuzzy" groups
// (small typos like MYRNA/MYRNS). Leaves lastname-match and mixed groups
// alone — those need human judgment.
//
// Body params:
//   DryRun       (optional) — preview without deleting
//   ChangedBy    (required) — admin email
//   maxDistance  (optional, default 2) — Levenshtein threshold per pair
function handleFuzzyDeduplicateCustomers(body) {
  var changedBy   = String((body && (body.ChangedBy || body.CallerEmail)) || "").trim();
  var dryRun      = !!(body && (body.DryRun === true || body.DryRun === "true" || body.dryRun === true));
  var maxDistance = parseInt((body && (body.maxDistance || body.MaxDistance)) || "2", 10) || 2;
  if (!changedBy) return jsonResponse({ ok: false, error: "ChangedBy required (admin email)" });

  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var headers = data[0].map(function(h){ return String(h || "").trim(); });
  function colIdx(name) {
    for (var i = 0; i < headers.length; i++) {
      if (headers[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var iMeter = colIdx("MeterNo");
  var iAcct  = colIdx("AccountNo");
  var iCust  = colIdx("CustomerName"); if (iCust === -1) iCust = colIdx("Customer");
  var iLast  = colIdx("LastName");
  var iFirst = colIdx("FirstName");
  if (iMeter === -1) return jsonResponse({ ok: false, error: "MeterNo column not found." });
  if (iAcct  === -1) return jsonResponse({ ok: false, error: "AccountNo column not found." });
  if (iCust  === -1) return jsonResponse({ ok: false, error: "CustomerName/Customer column not found." });

  // Override the fuzzy threshold per the caller — namesAreFuzzyEqual_ already
  // accepts a maxDistance arg; classifyMeterGroup_ uses 2 by default.
  function classifyHere(rows) {
    var firstNorm = normalizeNameForDedup_(rows[0].customerName);
    var allStrict = rows.every(function(r){ return normalizeNameForDedup_(r.customerName) === firstNorm; });
    if (allStrict) return "all-same-strict";
    var allFuzzy = rows.every(function(r){
      return namesAreFuzzyEqual_(r.customerName, rows[0].customerName, maxDistance);
    });
    if (allFuzzy) return "all-same-fuzzy";
    return "skip";
  }

  var groups = {};
  for (var r = 1; r < data.length; r++) {
    var meter = String(data[r][iMeter] || "").trim();
    if (!meter) continue;
    if (!groups[meter]) groups[meter] = [];
    groups[meter].push({
      sheetRow:     r + 1,
      accountNo:    String(data[r][iAcct]  || "").trim(),
      customerName: String(data[r][iCust]  || "").trim(),
      lastName:     iLast  !== -1 ? String(data[r][iLast]  || "").trim() : "",
      firstName:    iFirst !== -1 ? String(data[r][iFirst] || "").trim() : ""
    });
  }

  var rowsToDelete = [];
  var strictGroupsRemoved = 0, fuzzyGroupsRemoved = 0, skipped = 0;
  var sampleRemovals = [], sampleSkipped = [];

  for (var meterNo in groups) {
    var g = groups[meterNo];
    if (g.length < 2) continue;
    var cls = classifyHere(g);
    if (cls === "skip") {
      skipped++;
      if (sampleSkipped.length < 6) {
        sampleSkipped.push({
          meter: meterNo,
          accountsAndNames: g.map(function(e){ return e.accountNo + ": " + e.customerName; })
        });
      }
      continue;
    }

    g.sort(function(a, b){ return a.accountNo.localeCompare(b.accountNo); });
    var keep = g[0];
    var remove = g.slice(1);
    if (cls === "all-same-strict") strictGroupsRemoved++; else fuzzyGroupsRemoved++;

    if (sampleRemovals.length < 8) {
      sampleRemovals.push({
        meter:          meterNo,
        classification: cls,
        kept:           keep.accountNo + " (" + keep.customerName + ")",
        removed:        remove.map(function(e){ return e.accountNo + " (" + e.customerName + ")"; })
      });
    }
    remove.forEach(function(e){ rowsToDelete.push(e.sheetRow); });
  }

  if (!dryRun && rowsToDelete.length > 0) {
    rowsToDelete.sort(function(a, b){ return b - a; });
    rowsToDelete.forEach(function(rowNum){ sheet.deleteRow(rowNum); });
    appendStatusHistoryRow_({
      accountNo:  "(fuzzy dedup)",
      customerId: "",
      axis:       "MIGRATION",
      fromStatus: "",
      toStatus:   "Deduplicated (fuzzy)",
      reason:     "Removed " + rowsToDelete.length + " typo-duplicate rows. " +
                  "Strict groups: " + strictGroupsRemoved + ". Fuzzy groups: " + fuzzyGroupsRemoved +
                  ". Skipped (mixed/lastname): " + skipped + ". maxDistance=" + maxDistance,
      changedBy:  changedBy
    });
  }

  return jsonResponse({
    ok: true, success: true,
    dryRun: dryRun,
    maxDistance: maxDistance,
    message: dryRun
      ? "DRY RUN: would remove " + rowsToDelete.length + " typo-duplicate row(s)."
      : "Removed " + rowsToDelete.length + " typo-duplicate row(s).",
    strictGroupsRemoved:  strictGroupsRemoved,
    fuzzyGroupsRemoved:   fuzzyGroupsRemoved,
    skippedGroups:        skipped,
    customersRemoved:     rowsToDelete.length,
    sampleRemovals:       sampleRemovals,
    sampleSkipped:        sampleSkipped
  });
}

function handleListDuplicateMeters(params) {
  var minSize = parseInt((params && (params.minGroupSize || params.minsize)) || "2", 10) || 2;

  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var headers = data[0].map(function(h){ return String(h || "").trim(); });
  function colIdx(name) {
    for (var i = 0; i < headers.length; i++) {
      if (headers[i].toLowerCase() === String(name).toLowerCase()) return i;
    }
    return -1;
  }
  var iMeter = colIdx("MeterNo");
  var iAcct  = colIdx("AccountNo");
  var iCust  = colIdx("CustomerName"); if (iCust  === -1) iCust  = colIdx("Customer");
  var iLast  = colIdx("LastName");
  var iFirst = colIdx("FirstName");

  if (iMeter === -1) return jsonResponse({ ok: false, error: "MeterNo column not found." });

  var groups = {};
  for (var r = 1; r < data.length; r++) {
    var meter = String(data[r][iMeter] || "").trim();
    if (!meter) continue;
    if (!groups[meter]) groups[meter] = [];
    groups[meter].push({
      sheetRow:     r + 1,
      accountNo:    iAcct  !== -1 ? String(data[r][iAcct]  || "").trim() : "",
      customerName: iCust  !== -1 ? String(data[r][iCust]  || "").trim() : "",
      lastName:     iLast  !== -1 ? String(data[r][iLast]  || "").trim() : "",
      firstName:    iFirst !== -1 ? String(data[r][iFirst] || "").trim() : ""
    });
  }

  var summary = { "all-same-strict": 0, "all-same-fuzzy": 0, "lastname-match": 0, "mixed": 0 };
  var list = [];
  for (var meterNo in groups) {
    var g = groups[meterNo];
    if (g.length < minSize) continue;
    var cls = classifyMeterGroup_(g);
    summary[cls] = (summary[cls] || 0) + 1;
    list.push({
      meter:          meterNo,
      groupSize:      g.length,
      classification: cls,
      rows:           g
    });
  }
  // Sort so the most actionable cases come first
  var order = { "all-same-strict": 0, "all-same-fuzzy": 1, "lastname-match": 2, "mixed": 3 };
  list.sort(function(a, b){
    var d = (order[a.classification] - order[b.classification]);
    return d !== 0 ? d : (b.groupSize - a.groupSize);
  });

  return jsonResponse({
    ok: true, success: true,
    totalDuplicateMeters: list.length,
    summary: summary,
    groups: list
  });
}

// ============================================================
// APPROVAL QUEUE (Phase 3) — specialist writes flow through here.
// ============================================================

function getOrCreatePendingApprovalsSheet_() {
  var ss = getSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_PENDING_APPROVALS);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_PENDING_APPROVALS);
    sheet.appendRow(PENDING_APPROVALS_HEADERS);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    sheet.appendRow(PENDING_APPROVALS_HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function generateRequestId_(sheet) {
  var tz    = Session.getScriptTimeZone();
  var stamp = Utilities.formatDate(new Date(), tz, "yyyyMMdd");
  // Sequence = count of rows already starting with REQ-<today>
  var seq = 1;
  if (sheet.getLastRow() > 1) {
    var ids = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).indexOf("REQ-" + stamp) === 0) seq++;
    }
  }
  return "REQ-" + stamp + "-" + ("000" + seq).slice(-3);
}

function buildRequestSummary_(op, body) {
  var acct = body && (body.AccountNo || body.accountNo);
  switch (op) {
    case "addcustomer":
    case "addapplication":
    case "create":
      return "New customer: " + String(body.FirstName || "") + " " + String(body.LastName || "");
    case "updatecustomer":
    case "update":
      var fields = [];
      ["FirstName","LastName","MiddleInitial","Suffix","Address","MeterNo","TapstandNo","ContactNo","Type"]
        .forEach(function(k){ if (body[k] !== undefined) fields.push(k); });
      return "Edit profile" + (fields.length ? " (" + fields.join(", ") + ")" : "") + " on " + (acct || "(no acct)");
    case "updateapplicationstatus":
      return "Application status: " + (body.FromStatus || "?") + " → " + (body.NewStatus || "?") + " on " + (acct || "(no acct)");
    case "updatecustomercategory":
      return "Category: " + (body.FromCategory || "?") + " → " + (body.NewCategory || body.NewStatus || "?") + " on " + (acct || "(no acct)");
    case "updatecustomerstatus":
      return "Status: " + (body.FromStatus || "?") + " → " + (body.NewStatus || "?") + " on " + (acct || "(no acct)");
    case "releasemeter":
      return "Meter released on " + (acct || "(no acct)");
    case "setinstallmentplan":
      return "Set installment plan on " + (acct || "(no acct)");
    default:
      return op;
  }
}

function resolveTargetCustomerName_(accountNo) {
  if (!accountNo) return "";
  try {
    var idx = locateCustomerRow_(accountNo);
    if (idx.rowIdx !== -1 && idx.iCustomer !== -1) {
      return String(idx.data[idx.rowIdx][idx.iCustomer] || "").trim();
    }
  } catch (_) {}
  return "";
}

function queueApprovalRequest_(op, body, requestedBy) {
  var sheet     = getOrCreatePendingApprovalsSheet_();
  var requestId = generateRequestId_(sheet);
  var tz        = Session.getScriptTimeZone();
  var stamp     = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
  var accountNo = String((body && (body.AccountNo || body.accountNo)) || "").trim();
  var custName  = String((body && (body.Customer || body.CustomerId)) || "").trim()
                  || resolveTargetCustomerName_(accountNo);
  var summary   = buildRequestSummary_(op, body || {});

  // Strip CallerEmail from the stored payload so it doesn't impersonate when
  // the request is later applied; we re-attach the approver's email at apply
  // time so audit log captures both requester and approver.
  var clean = {};
  for (var k in body) {
    if (k !== "CallerEmail" && k !== "callerEmail") clean[k] = body[k];
  }

  sheet.appendRow([
    requestId, stamp, requestedBy || "",
    op, accountNo, custName, summary, JSON.stringify(clean),
    "Pending", "", "", ""
  ]);

  return { ok: true, success: true, pending: true, requestId: requestId,
           message: "Submitted for review. An admin/manager will approve or reject this change." };
}

function findPendingRequestRow_(requestId) {
  var sheet = getOrCreatePendingApprovalsSheet_();
  if (sheet.getLastRow() < 2) return { sheet: sheet, rowIdx: -1 };
  var data  = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(requestId).trim()) {
      return { sheet: sheet, rowIdx: i, row: data[i], headers: data[0] };
    }
  }
  return { sheet: sheet, rowIdx: -1 };
}

function applyQueuedPayload_(op, payload, approverEmail) {
  // Re-attach the approver's CallerEmail so the inner handler's role check
  // passes (the approver is admin/manager, not the original specialist).
  payload = payload || {};
  payload.CallerEmail = approverEmail;
  if (!payload.ChangedBy) payload.ChangedBy = approverEmail;

  switch (op) {
    case "addcustomer":
    case "create":
    case "addapplication":      return handleAddApplication ? handleAddApplication(payload) : handleAddCustomer(payload);
    case "updatecustomer":
    case "update":              return handleUpdateCustomer(payload);
    case "updateapplicationstatus": return handleUpdateApplicationStatus(payload);
    case "updatecustomercategory":  return handleUpdateCustomerCategory(payload);
    case "updatecustomerstatus":    return handleUpdateCustomerStatus(payload);
    case "setinstallmentplan":      return handleSetInstallmentPlan(payload);
    case "releasemeter":            return handleReleaseMeter(payload);
    default: return jsonResponse({ ok: false, error: "Unknown queued op: " + op });
  }
}

function handleApproveRequest(body) {
  var requestId = String(body.RequestID || body.requestId || "").trim();
  var approver  = String(body.ChangedBy || body.CallerEmail || "").trim();
  if (!requestId) return jsonResponse({ ok: false, error: "RequestID required" });
  if (!approver)  return jsonResponse({ ok: false, error: "Approver email required" });

  var found = findPendingRequestRow_(requestId);
  if (found.rowIdx === -1) return jsonResponse({ ok: false, error: "Request not found: " + requestId });

  var headers = found.headers;
  var row     = found.row;
  var iStatus = headers.indexOf("Status");
  if (String(row[iStatus] || "").trim().toUpperCase() !== "PENDING") {
    return jsonResponse({ ok: false, error: "Request already resolved: " + row[iStatus] });
  }

  var op      = String(row[headers.indexOf("Op")] || "").trim();
  var payload;
  try { payload = JSON.parse(String(row[headers.indexOf("Payload")] || "{}")); }
  catch (e) { return jsonResponse({ ok: false, error: "Invalid stored payload for " + requestId }); }

  // Apply the queued operation. Inner handler returns a JSON response we
  // pass through unchanged on failure; on success we mark the row Approved.
  var applyResult = applyQueuedPayload_(op, payload, approver);
  var parsed;
  try { parsed = JSON.parse(applyResult.getContent()); }
  catch (e) { parsed = { ok: false, error: "Apply step produced non-JSON response" }; }

  if (parsed.ok === false) {
    // Don't mark the request resolved — let the approver retry after fixing.
    return jsonResponse({ ok: false, error: "Apply failed: " + (parsed.error || "unknown"), requestId: requestId });
  }

  var tz    = Session.getScriptTimeZone();
  var stamp = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
  found.sheet.getRange(found.rowIdx + 1, iStatus + 1).setValue("Approved");
  found.sheet.getRange(found.rowIdx + 1, headers.indexOf("ResolvedAt") + 1).setValue(stamp);
  found.sheet.getRange(found.rowIdx + 1, headers.indexOf("ResolvedBy") + 1).setValue(approver);

  return jsonResponse({
    ok: true, success: true, message: "Request approved and applied.",
    requestId: requestId, op: op, applyResult: parsed
  });
}

// Approves a specific set of RequestIDs (or all currently PENDING if RequestIDs
// is omitted). Each request is validated and applied individually so a failure
// on one item does not roll back the others. Returns a per-item results array.
function handleBulkApproveRequests(body) {
  var approver   = String(body.ChangedBy || body.CallerEmail || "").trim();
  var requestIds = body.RequestIDs;
  if (!approver) return jsonResponse({ ok: false, error: "Approver email required" });

  var idsToApprove;
  if (Array.isArray(requestIds) && requestIds.length > 0) {
    idsToApprove = requestIds.map(function(id) { return String(id).trim(); }).filter(Boolean);
    if (!idsToApprove.length) return jsonResponse({ ok: false, error: "No valid RequestIDs supplied" });
  } else {
    // No specific list — approve all that are currently PENDING
    var pendingResult = handleGetPendingApprovals({ status: "Pending" });
    var pendingData;
    try { pendingData = JSON.parse(pendingResult.getContent()); } catch (e) { pendingData = { ok: false }; }
    if (!pendingData.ok) return jsonResponse({ ok: false, error: "Could not load pending requests" });
    idsToApprove = (pendingData.items || []).map(function(it) { return String(it.RequestID).trim(); });
    if (!idsToApprove.length) {
      return jsonResponse({ ok: true, results: [], approved: 0, failed: 0, total: 0,
        message: "No pending requests to approve." });
    }
  }

  var results = [];
  var approved = 0, failed = 0;
  for (var i = 0; i < idsToApprove.length; i++) {
    var rid = idsToApprove[i];
    var r = handleApproveRequest({ RequestID: rid, ChangedBy: approver });
    var parsed;
    try { parsed = JSON.parse(r.getContent()); } catch (e) { parsed = { ok: false, error: "Parse error" }; }
    results.push({ requestId: rid, ok: parsed.ok === true, error: parsed.error || null });
    if (parsed.ok === true) { approved++; } else { failed++; }
  }

  return jsonResponse({
    ok: true,
    approved: approved,
    failed: failed,
    total: idsToApprove.length,
    results: results,
    message: approved + " request(s) approved" + (failed > 0 ? ", " + failed + " failed." : ".")
  });
}

function handleRejectRequest(body) {
  var requestId = String(body.RequestID || body.requestId || "").trim();
  var approver  = String(body.ChangedBy || body.CallerEmail || "").trim();
  var reason    = String(body.Reason || "").trim();
  if (!requestId) return jsonResponse({ ok: false, error: "RequestID required" });
  if (!approver)  return jsonResponse({ ok: false, error: "Approver email required" });
  if (!reason)    return jsonResponse({ ok: false, error: "Reason required for rejection" });

  var found = findPendingRequestRow_(requestId);
  if (found.rowIdx === -1) return jsonResponse({ ok: false, error: "Request not found: " + requestId });

  var headers = found.headers;
  var iStatus = headers.indexOf("Status");
  if (String(found.row[iStatus] || "").trim().toUpperCase() !== "PENDING") {
    return jsonResponse({ ok: false, error: "Request already resolved: " + found.row[iStatus] });
  }

  var tz    = Session.getScriptTimeZone();
  var stamp = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd HH:mm:ss");
  found.sheet.getRange(found.rowIdx + 1, iStatus + 1).setValue("Rejected");
  found.sheet.getRange(found.rowIdx + 1, headers.indexOf("ResolvedAt") + 1).setValue(stamp);
  found.sheet.getRange(found.rowIdx + 1, headers.indexOf("ResolvedBy") + 1).setValue(approver);
  found.sheet.getRange(found.rowIdx + 1, headers.indexOf("ResolutionReason") + 1).setValue(reason);

  return jsonResponse({ ok: true, success: true, message: "Request rejected.", requestId: requestId });
}

function readApprovalsAsObjects_(filterFn) {
  var sheet = getOrCreatePendingApprovalsSheet_();
  if (sheet.getLastRow() < 2) return [];
  var data    = sheet.getDataRange().getValues();
  var headers = data[0];
  var out = [];
  for (var i = 1; i < data.length; i++) {
    var obj = {};
    for (var c = 0; c < headers.length; c++) {
      var h = String(headers[c]).trim();
      if (h) obj[h] = data[i][c];
    }
    if (!filterFn || filterFn(obj)) out.push(obj);
  }
  return out;
}

function handleGetPendingApprovals(params) {
  var statusFilter = String((params && (params.status || params.Status)) || "Pending").trim();
  var items = readApprovalsAsObjects_(function(r) {
    if (!statusFilter || statusFilter.toLowerCase() === "all") return true;
    return String(r.Status || "").trim().toLowerCase() === statusFilter.toLowerCase();
  });
  // Most recent first
  items.sort(function(a, b) {
    return String(b.RequestedAt || "").localeCompare(String(a.RequestedAt || ""));
  });
  return jsonResponse({ ok: true, success: true, items: items, count: items.length });
}

function handleGetPendingApprovalsCount(params) {
  var items = readApprovalsAsObjects_(function(r) {
    return String(r.Status || "").trim().toLowerCase() === "pending";
  });
  return jsonResponse({ ok: true, success: true, count: items.length });
}

function handleGetMyRequests(params) {
  var email = String((params && (params.CallerEmail || params.callerEmail)) || "").trim().toLowerCase();
  if (!email) return jsonResponse({ ok: false, error: "CallerEmail required" });
  var items = readApprovalsAsObjects_(function(r) {
    return String(r.RequestedBy || "").trim().toLowerCase() === email;
  });
  items.sort(function(a, b) {
    return String(b.RequestedAt || "").localeCompare(String(a.RequestedAt || ""));
  });
  return jsonResponse({ ok: true, success: true, items: items, count: items.length });
}

function handleAddCustomer(body) {
  var sheet = getCustomerSheet();

  // Normalize field aliases → actual CustomerDetails column names
  body.CustomerName  = String(body.CustomerName  || body.Customer    || body.CustomerId  || "").trim();
  body.AccountType   = String(body.AccountType   || body.Type        || "").trim();
  body.ContactNo     = String(body.ContactNo     || "").trim();
  body.MeterNo       = String(body.MeterNo       || "").trim();

  // New applications are automatically approved and activated upon submission.
  body.AccountStatus   = CUSTOMER_STATUS_ACTIVE;
  body.AccountCategory = "";
  body.ConnectionDate  = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

  // Auto-generate AccountNo if not provided
  if (!String(body.AccountNo || "").trim()) {
    var nextRow = sheet.getLastRow() + 1;
    body.AccountNo = body.MeterNo
      ? body.MeterNo + "-" + nextRow
      : "APP-" + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyyMMdd") +
        "-" + String(Math.floor(Math.random() * 9000 + 1000));
  }

  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var newRow  = headers.map(function(h) {
    var col = h.toString().trim();
    return (col && body[col] !== undefined) ? body[col] : "";
  });
  sheet.appendRow(newRow);
  var savedRow = sheet.getLastRow();

  // If a payable amount was provided, write to CustomerPayables
  var payableAmount = parseAmount(body.PayableAmount);
  if (payableAmount && payableAmount > 0) {
    try {
      var appId   = String(body.ApplicationID || body.applicationId || "").trim();
      var address = String(body.Address || "").trim();
      var pType   = String(body.PayableType   || "INSTALLATION_FEE").trim().toUpperCase();
      var pDesc   = String(body.PayableDescription || body.PayableType || "Installation Fee").trim();
      var pPlan   = String(body.PaymentPlan   || "FULL").trim().toUpperCase();
      var remarks = String(body.Remarks       || body.remarks       || "").trim();

      // Server-side enforcement: Installation Fee is always ₱7,500.
      if (pType === "INSTALLATION_FEE") payableAmount = INSTALLATION_FEE_FIXED_AMOUNT;

      writeCustomerPayable_(appId, body.AccountNo, body.CustomerName, address, pType, pDesc,
                            payableAmount, 0, pPlan, PAYABLE_STATUS_UNPAID, remarks);
    } catch (cpEx) {
      Logger.log("CustomerPayables write skipped: " + cpEx.toString());
    }
  }

  return jsonResponse({ ok: true, success: true, message: "Customer added", row: savedRow, accountNo: body.AccountNo });
}

function handleDeleteCustomer(body) {
  var accountNo = (body.AccountNo || body.accountNo || body.account || "").toString().trim();
  if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo required" });

  var sheet   = getCustomerSheet();
  var data    = sheet.getDataRange().getValues();
  var iAccNo  = -1;

  for (var j = 0; j < data[0].length; j++) {
    if (data[0][j].toString().trim() === "AccountNo") { iAccNo = j; break; }
  }

  for (var i = 1; i < data.length; i++) {
    if (iAccNo >= 0 && data[i][iAccNo].toString().trim() === accountNo) {
      sheet.deleteRow(i + 1);
      return jsonResponse({ ok: true, success: true, message: "Customer deleted" });
    }
  }
  return jsonResponse({ ok: false, success: false, error: "Customer not found: " + accountNo });
}

// Adds Android compatibility aliases to a customer object (non-destructive)
function addCustomerAliases(obj) {
  if (obj["CustomerName"] !== undefined && obj["Customer"] === undefined) {
    obj["Customer"] = obj["CustomerName"];
  }
  if (obj["AccountType"] !== undefined && obj["Type"] === undefined) {
    obj["Type"] = obj["AccountType"];
  }
  if (obj["AccountStatus"] !== undefined && obj["Status"] === undefined) {
    obj["Status"] = obj["AccountStatus"];
  }
}

// ============================================================
// READINGS — handleAddReading (controlled append — duplicate-safe)
// Rule: one reading per AccountNo + BillingMonth.
// A duplicate returns { ok: false, duplicate: true, ... }.
// ============================================================

function handleAddReading(body) {
  // Backward compatibility: normalize old Android field names
  if (!body.AccountNo && (body.AccountNumber || body.accountNo))
    body.AccountNo = body.AccountNumber || body.accountNo;
  if (!body.Customer && (body.CustomerName || body.customerName))
    body.Customer = body.CustomerName || body.customerName;
  if (!body.MeterNo && (body.MeterNumber || body.meterNo))
    body.MeterNo = body.MeterNumber || body.meterNo;
  if ((body.PrevRdg === undefined || body.PrevRdg === "") && (body.PreviousReading || body.previousReading))
    body.PrevRdg = body.PreviousReading || body.previousReading;
  if ((body.PresRdg === undefined || body.PresRdg === "") && (body.PresentReading || body.presentReading))
    body.PresRdg = body.PresentReading || body.presentReading;
  if (!body.ReaderID && (body.MeterReader || body.Reader || body.readerId))
    body.ReaderID = body.MeterReader || body.Reader || body.readerId;
  if (!body.DeviceID && (body.deviceId || body.deviceID || body.AndroidID || body.androidId))
    body.DeviceID = body.deviceId || body.deviceID || body.AndroidID || body.androidId;

  var accountNo = (body.AccountNo || "").toString().trim();
  var customer  = (body.Customer  || "").toString().trim();
  var meterNo   = (body.MeterNo   || "").toString().trim();
  var readerID  = (body.ReaderID  || "").toString().trim();
  var deviceID  = (body.DeviceID  || "").toString().trim();

  if (!accountNo) return jsonResponse({ ok: false, success: false, error: "AccountNo is required" });
  if (!customer)  return jsonResponse({ ok: false, success: false, error: "Customer is required" });
  if (!meterNo)   return jsonResponse({ ok: false, success: false, error: "MeterNo is required" });
  if (!readerID)  return jsonResponse({ ok: false, success: false, error: "ReaderID is required" });

  var presRdgRaw = body.PresRdg;
  if (presRdgRaw === undefined || presRdgRaw === null || presRdgRaw.toString().trim() === "") {
    return jsonResponse({ ok: false, success: false, error: "PresRdg is required" });
  }
  var presRdgStr = presRdgRaw.toString().trim().replace(/[^0-9.\-]/g, "");
  var presRdg    = parseFloat(presRdgStr);
  if (isNaN(presRdg)) {
    return jsonResponse({ ok: false, success: false, error: "PresRdg must be a valid number" });
  }

  var prevRdgRaw = body.PrevRdg;
  var prevRdg = (prevRdgRaw === undefined || prevRdgRaw === null || prevRdgRaw.toString().trim() === "")
                ? 0
                : parseNumberSafe(prevRdgRaw);

  if (presRdg < prevRdg) {
    return jsonResponse({ ok: false, success: false, error: "Present reading cannot be lower than previous reading" });
  }

  var billingMonth = normalizeBillingMonth(body.BillingMonth);
  if (!billingMonth) {
    return jsonResponse({ ok: false, success: false, error: "BillingMonth is required in YYYY-MM format" });
  }

  var readingDate;
  var rawDate = (body.ReadingDate || "").toString().trim();
  if (rawDate === "") {
    readingDate = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  } else {
    readingDate = normalizeDateYMD(rawDate);
    if (!readingDate) {
      return jsonResponse({ ok: false, success: false, error: "ReadingDate must be in YYYY-MM-DD format" });
    }
  }

  var consumption = parseFloat((presRdg - prevRdg).toFixed(4));

  var sheet = getReadingsSheet();
  ensureReadingsHeaders(sheet);

  var existing = findExistingReadingByAccountAndMonth(sheet, accountNo, billingMonth);
  if (existing) {
    return jsonResponse({
      ok:                false,
      success:           false,
      duplicate:         true,
      error:             "Reading already exists for this account and billing month",
      AccountNo:         existing.AccountNo,
      BillingMonth:      existing.BillingMonth,
      ExistingReadingID: existing.ReadingID,
      ExistingRow:       existing.row
    });
  }

  var now       = new Date();
  var timestamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
  var readingID = generateReadingID(now);

  var hMap   = getHeaderMap(sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]);
  var newRow = new Array(READINGS_HEADERS.length).fill("");

  newRow[hMap["ReadingID"]]    = readingID;
  newRow[hMap["Timestamp"]]    = timestamp;
  newRow[hMap["ReaderID"]]     = readerID;
  newRow[hMap["AccountNo"]]    = accountNo;
  newRow[hMap["Customer"]]     = customer;
  newRow[hMap["MeterNo"]]      = meterNo;
  newRow[hMap["PrevRdg"]]      = prevRdg;
  newRow[hMap["PresRdg"]]      = presRdg;
  newRow[hMap["ReadingDate"]]  = readingDate;
  newRow[hMap["Consumption"]]  = consumption;
  newRow[hMap["BillingMonth"]] = billingMonth;
  newRow[hMap["DeviceID"]]     = deviceID;

  sheet.appendRow(newRow);

  return jsonResponse({
    ok:           true,
    success:      true,
    message:      "Reading saved",
    ReadingID:    readingID,
    row:          sheet.getLastRow(),
    AccountNo:    accountNo,
    PresRdg:      presRdg,
    BillingMonth: billingMonth
  });
}

// ============================================================
// READINGS — findExistingReadingByAccountAndMonth
// Bottom-to-top search; returns null if no duplicate.
// ============================================================

function findExistingReadingByAccountAndMonth(sheet, accountNo, billingMonth) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return null;

  var headers = readHeaders_(sheet);
  var h = getHeaderMap(headers);

  var iAccountNo    = h["AccountNo"]    !== undefined ? h["AccountNo"]    : -1;
  var iBillingMonth = h["BillingMonth"] !== undefined ? h["BillingMonth"] : -1;
  var iReadingID    = h["ReadingID"]    !== undefined ? h["ReadingID"]    : -1;

  if (iAccountNo === -1 || iBillingMonth === -1) return null;

  // Read just the two key columns instead of the entire data range.
  var acctCol  = sheet.getRange(2, iAccountNo    + 1, lastRow - 1, 1).getValues();
  var monthCol = sheet.getRange(2, iBillingMonth + 1, lastRow - 1, 1).getValues();
  var accNorm   = accountNo.trim().toLowerCase();
  var monthNorm = billingMonth.trim();

  for (var i = acctCol.length - 1; i >= 0; i--) {
    var rowAccount = String(acctCol[i][0]  == null ? "" : acctCol[i][0]).trim();
    var rowMonth   = normalizeBillingMonth(String(monthCol[i][0] == null ? "" : monthCol[i][0]).trim());
    if (rowAccount.toLowerCase() === accNorm && rowMonth === monthNorm) {
      var rowNum = i + 2;
      var readingID = "";
      if (iReadingID >= 0) {
        readingID = String(sheet.getRange(rowNum, iReadingID + 1).getValue() || "").trim();
      }
      return {
        row:          rowNum,
        ReadingID:    readingID,
        AccountNo:    rowAccount,
        BillingMonth: rowMonth
      };
    }
  }

  return null;
}

// ============================================================
// READINGS — handleGetLatestReading
// ============================================================

function handleGetLatestReading(params) {
  var accountNo = (params.AccountNo || params.accountNo || "").toString().trim();
  var meterNo   = (params.MeterNo   || params.meterNo   || "").toString().trim();

  if (!accountNo && !meterNo) {
    return jsonResponse({ ok: false, success: false, error: "AccountNo or MeterNo is required" });
  }

  var sheet   = getReadingsSheet();
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return jsonResponse({ ok: true, success: true, message: "No previous reading found", PrevRdg: "0.00", PresRdg: "" });
  }

  var headers = readHeaders_(sheet);
  var h = getHeaderMap(headers);

  var iAccountNo    = h["AccountNo"]    !== undefined ? h["AccountNo"]    : -1;
  var iMeterNo      = h["MeterNo"]      !== undefined ? h["MeterNo"]      : -1;
  var iPresRdg      = h["PresRdg"]      !== undefined ? h["PresRdg"]      : -1;
  var iReadingID    = h["ReadingID"]    !== undefined ? h["ReadingID"]    : -1;
  var iBillingMonth = h["BillingMonth"] !== undefined ? h["BillingMonth"] : -1;
  var iReadingDate  = h["ReadingDate"]  !== undefined ? h["ReadingDate"]  : -1;

  // Original semantics: AccountNo lookup wins if provided; MeterNo is the
  // fallback. Bottom-up scan (lastOnly:true) returns the most recent row.
  var rowNum = -1;
  if (accountNo && iAccountNo >= 0) {
    rowNum = findRowByColumnEq_(sheet, iAccountNo, accountNo, { lastOnly: true });
  } else if (meterNo && iMeterNo >= 0) {
    // MeterNo comparison in the original was case-sensitive (no .toLowerCase()).
    rowNum = findRowByColumnEq_(sheet, iMeterNo, meterNo, { caseSensitive: true, lastOnly: true });
  }

  if (rowNum < 0) {
    return jsonResponse({
      ok: true, success: true,
      message: "No previous reading found",
      PrevRdg: "0.00", PresRdg: "", ReadingID: "", BillingMonth: "", ReadingDate: ""
    });
  }

  // Read just the matched row.
  var row = sheet.getRange(rowNum, 1, 1, headers.length).getValues()[0];
  var presVal = parseNumberSafe(row[iPresRdg]);
  return jsonResponse({
    ok:           true,
    success:      true,
    AccountNo:    iAccountNo    >= 0 ? row[iAccountNo].toString().trim()    : accountNo,
    MeterNo:      iMeterNo      >= 0 ? row[iMeterNo].toString().trim()      : meterNo,
    PrevRdg:      presVal.toFixed(2),
    PresRdg:      "",
    ReadingID:    iReadingID    >= 0 ? row[iReadingID].toString().trim()    : "",
    BillingMonth: iBillingMonth >= 0 ? row[iBillingMonth].toString().trim() : "",
    ReadingDate:  iReadingDate  >= 0 ? row[iReadingDate].toString().trim()  : ""
  });
}

// ============================================================
// READINGS — handleGetAllLatestReadings
// Returns one entry per AccountNo: the most recent reading.
// Used by Android to seed the offline previous-reading cache.
// ============================================================

function handleGetAllLatestReadings(params) {
  var sheet   = getReadingsSheet();
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return jsonResponse([]);

  var data = sheet.getDataRange().getValues();
  var h    = getHeaderMap(data[0]);

  var iAccountNo    = h["AccountNo"]    !== undefined ? h["AccountNo"]    : -1;
  var iMeterNo      = h["MeterNo"]      !== undefined ? h["MeterNo"]      : -1;
  var iPresRdg      = h["PresRdg"]      !== undefined ? h["PresRdg"]      : -1;
  var iBillingMonth = h["BillingMonth"] !== undefined ? h["BillingMonth"] : -1;
  var iReadingDate  = h["ReadingDate"]  !== undefined ? h["ReadingDate"]  : -1;
  var iReadingID    = h["ReadingID"]    !== undefined ? h["ReadingID"]    : -1;

  if (iAccountNo === -1) return jsonResponse([]);

  var seen    = {};
  var results = [];

  // Scan bottom-to-top; first occurrence of each AccountNo is the latest
  for (var i = data.length - 1; i >= 1; i--) {
    var row       = data[i];
    var accountNo = row[iAccountNo].toString().trim();
    if (!accountNo || seen[accountNo]) continue;
    seen[accountNo] = true;

    results.push({
      AccountNo:    accountNo,
      MeterNo:      iMeterNo      >= 0 ? row[iMeterNo].toString().trim()      : "",
      PresRdg:      iPresRdg      >= 0 ? parseNumberSafe(row[iPresRdg])       : 0,
      BillingMonth: iBillingMonth >= 0 ? row[iBillingMonth].toString().trim() : "",
      ReadingDate:  iReadingDate  >= 0 ? row[iReadingDate].toString().trim()  : "",
      ReadingID:    iReadingID    >= 0 ? row[iReadingID].toString().trim()    : ""
    });
  }

  return ContentService
    .createTextOutput(JSON.stringify(results))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================
// BILLING — handleGetAdjustments
// ============================================================

function getPendingCustomerPayablesSummary_(accountNo) {
  var result = { totalBalance: 0, rows: [] };
  accountNo = String(accountNo || "").trim();
  if (!accountNo) return result;

  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet || sheet.getLastRow() < 2) return result;

    var rows = getSheetRowsByAccountNo(sheet, accountNo);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var status = String(row.Status || "").trim().toUpperCase();
      if (status === "PAID" || status === "CANCELLED" || status === "VOID") continue;

      var net = parseNumberSafe(row.NetAmount) || parseNumberSafe(row.OriginalAmount) || parseNumberSafe(row.GrossAmount) || 0;
      var paid = parseNumberSafe(row.AmountPaid) || 0;
      var balance = parseNumberSafe(row.Balance);
      if (balance === null || isNaN(balance) || balance < 0) balance = Math.max(net - paid, 0);
      // Recompute when stored as 0 but record is still UNPAID/PARTIAL (stale Balance cell)
      if (balance <= 0.009 && status !== "PAID" && net > paid + 0.009) balance = Math.max(net - paid, 0);
      if (balance <= 0) continue;

      result.totalBalance += balance;
      result.rows.push(row);
    }
  } catch (ex) {
    Logger.log("CustomerPayables fetch error in getPendingCustomerPayablesSummary_: " + ex.message);
  }

  result.totalBalance = Math.round(result.totalBalance * 100) / 100;
  return result;
}

/**
 * Compute this month's installment amortization for an account by reading
 * active INSTALLMENT-plan rows from CustomerPayables.
 *
 * Returns:
 *   {
 *     totalMonthlyDue:   Number,
 *     futureBalance:     Number,                // sum of (Balance - thisMonthDue)
 *     breakdown:         [ { payableId, payableType, label, description,
 *                            monthlyDue, balanceBefore, balanceAfter,
 *                            termMonths, monthsRemaining } ],
 *     referencePayables: [ { payableId, payableType, label, description,
 *                            balance, paymentPlan } ]   // non-INSTALLMENT
 *   }
 *
 * "thisMonthDue" for a plan = min(MonthlyDue, Balance) so the final month
 * (which is usually a smaller residual) is charged correctly.
 */
function computeInstallmentDueThisMonth_(accountNo) {
  var result = { totalMonthlyDue: 0, futureBalance: 0, breakdown: [], referencePayables: [] };
  accountNo = String(accountNo || "").trim();
  if (!accountNo) return result;

  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet || sheet.getLastRow() < 2) return result;

    var rows = getSheetRowsByAccountNo(sheet, accountNo);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var status = String(row.Status || "").trim().toUpperCase();
      if (status === "PAID" || status === "CANCELLED" || status === "VOID") continue;

      var net  = parseNumberSafe(row.NetAmount)
              || parseNumberSafe(row.OriginalAmount)
              || parseNumberSafe(row.GrossAmount) || 0;
      var paid = parseNumberSafe(row.AmountPaid) || 0;
      var balance = parseNumberSafe(row.Balance);
      if (balance === null || isNaN(balance) || balance < 0) balance = Math.max(net - paid, 0);
      if (balance <= 0.009) continue;

      var plan       = String(row.PaymentPlan || "").trim().toUpperCase();
      var monthlyDue = parseNumberSafe(row.MonthlyDue) || 0;
      var termMonths = parseNumberSafe(row.TermMonths) || 0;

      var pType = String(row.PayableType || "OTHER").trim().toUpperCase();
      var pDesc = String(row.ItemDescription || row.Description || "").trim();
      var label = prettyPayableLabel_(pType, pDesc);

      if (plan === "INSTALLMENT" && monthlyDue > 0.009) {
        var thisMonthDue = Math.min(monthlyDue, balance);
        thisMonthDue = Math.round(thisMonthDue * 100) / 100;
        var futureBal = Math.max(Math.round((balance - thisMonthDue) * 100) / 100, 0);

        result.totalMonthlyDue += thisMonthDue;
        result.futureBalance   += futureBal;
        result.breakdown.push({
          payableId:       String(row.PayableID || "").trim(),
          payableType:     pType,
          label:           label,
          description:     pDesc,
          monthlyDue:      thisMonthDue,
          balanceBefore:   Math.round(balance * 100) / 100,
          balanceAfter:    futureBal,
          termMonths:      termMonths,
          monthsRemaining: monthlyDue > 0 ? Math.ceil(balance / monthlyDue) : 0
        });
      } else if (pType === "ARREARS") {
        // ARREARS-type payables are already accounted for by
        // computeArrearsForNewBill_ / sumOpenArrearsPayables_ and rolled into
        // this month's Arrears column. Including them here would make them
        // show up twice — once in Arrears, once in "Remaining Obligations".
        continue;
      } else {
        result.referencePayables.push({
          payableId:    String(row.PayableID || "").trim(),
          payableType:  pType,
          label:        label,
          description:  pDesc,
          balance:      Math.round(balance * 100) / 100,
          paymentPlan:  plan || "NONE"
        });
      }
    }

    result.totalMonthlyDue = Math.round(result.totalMonthlyDue * 100) / 100;
    result.futureBalance   = Math.round(result.futureBalance   * 100) / 100;
  } catch (ex) {
    Logger.log("computeInstallmentDueThisMonth_: " + ex.message);
  }
  return result;
}

function prettyPayableLabel_(type, description) {
  var typeUpper = String(type || "").trim().toUpperCase();
  var base;
  switch (typeUpper) {
    case "INSTALLATION_FEE":    base = "Installation Fee"; break;
    case "PIPE_HOSE":           base = "Pipe Hose / Materials"; break;
    case "SURCHARGE":           base = "Surcharge"; break;
    case "ARREARS":             base = "Arrears"; break;
    case "INSTALLMENT":         base = "Installment"; break;
    case "ADVANCE_PAYMENT":     base = "Advance Payment"; break;
    case "DISCOUNT_ADJUSTMENT": base = "Discount Adjustment"; break;
    case "":                    base = "Other"; break;
    default:
      base = typeUpper.replace(/_/g, " ");
      base = base.charAt(0).toUpperCase() + base.slice(1).toLowerCase();
  }
  var desc = String(description || "").trim();
  if (desc && desc.toLowerCase() !== base.toLowerCase()) return base + " — " + desc;
  return base;
}

function handleGetAdjustments(params) {
  var accountNo = (params.AccountNo || params.accountNo || "").toString().trim();
  var meterNo   = (params.MeterNo   || params.meterNo   || "").toString().trim();
  // NewBillingMonth lets the caller (mobile app preview) ask about the promo
  // for a specific month. Defaults to the current calendar month so the
  // preview matches what handleAddBill will use at save time.
  var newBillingMo = normalizeBillingMonth(
    (params.NewBillingMonth || params.newBillingMonth || "").toString().trim()
  ) || getCurrentBillingMonthYM_();

  // Active monthly promo (admin-managed) for the new bill's month. Returned
  // as a structured object so the mobile preview can render the itemized
  // "Discounts" line and apply the discount to its on-screen total without
  // a separate API call. Eligibility is server-checked against the
  // customer's AccountCategory (Active/Inactive/Temporary DC/Disconnected)
  // so the client doesn't have to know the rule.
  var activePromoOut = null;
  try {
    var promoForMonth = getActivePromoForMonth_(newBillingMo);
    if (promoForMonth) {
      var custStatus = lookupCustomerStatus_(accountNo);
      var reqStatus  = String(promoForMonth.EligibleStatus || "Active").trim();
      var eligible   = !reqStatus ||
        (custStatus && custStatus.toLowerCase() === reqStatus.toLowerCase());
      activePromoOut = {
        PromoID:             promoForMonth.PromoID,
        Name:                promoForMonth.Name,
        Description:         promoForMonth.Description,
        BillingMonth:        promoForMonth.BillingMonth,
        Type:                promoForMonth.Type,
        Amount:              promoForMonth.Amount,
        Cap:                 promoForMonth.Cap,
        EligibleStatus:      reqStatus,
        eligibleForCustomer: !!eligible,
        customerStatus:      custStatus || ""
      };
    }
  } catch (promoErr) {
    Logger.log("handleGetAdjustments promo lookup failed (non-fatal): " + promoErr.message);
  }

  var zero = {
    ok: true, success: true,
    arrears: 0, surcharges: 0, installment: 0, advances: 0, discounts: 0,
    paymentStatus: "UNPAID", amountPaid: 0, balance: 0,
    surchargeWaived: "NO", dueDate: "",
    totalPayablesBalance: 0, customerPayables: [],
    // New monthly-amortization fields (best-practice billing)
    installmentDueThisMonth: 0,
    installmentBreakdown: [],
    referencePayables: [],
    futurePayablesBalance: 0,
    // Preview-side arrears: mirrors what handleAddBill will compute at save.
    // estimatedArrearsForNewBill is the total; arrearsBreakdown lists the
    // sources (latest unpaid Billing row + open ARREARS payables).
    estimatedArrearsForNewBill: 0,
    arrearsBreakdown: [],
    // Preview-side past-due surcharge — 10% of the same items rolled into
    // Arrears (when the prior Billing row is past DueDate and not waived,
    // plus every open ARREARS payable).
    estimatedSurchargeForNewBill: 0,
    surchargeBreakdown: [],
    // Preview-side advance credits — sum of available ADVANCE_PAYMENT rows
    // (PayableType=ADVANCE_PAYMENT, Status=PAID, AmountPaid>0). Reported
    // uncapped at the preview stage so the reader can see the full credit
    // pool. handleAddBill caps the actually-applied amount at billGross so
    // the saved Advances column never exceeds the bill.
    estimatedAdvancesForNewBill: 0,
    advancesBreakdown: [],
    // Admin promo (or null) that handleAddBill will apply to a new bill for
    // newBillingMo. Mobile preview uses this to render the itemized
    // "Discounts" line + include the promo in the on-screen total.
    newBillingMonth: newBillingMo,
    activePromo: activePromoOut
  };

  try {
    var payableSummary = getPendingCustomerPayablesSummary_(accountNo);
    zero.totalPayablesBalance = payableSummary.totalBalance;
    zero.customerPayables = payableSummary.rows;

    // Compute this month's installment amortization from active INSTALLMENT plans
    var monthly = computeInstallmentDueThisMonth_(accountNo);
    zero.installmentDueThisMonth = monthly.totalMonthlyDue;
    zero.installmentBreakdown    = monthly.breakdown;
    zero.referencePayables       = monthly.referencePayables;
    zero.futurePayablesBalance   = monthly.futureBalance;

    // Compute estimated arrears for a NEW bill in the current calendar month.
    // The mobile app uses this for the preview; the actual save value comes
    // from handleAddBill running the same computation against reqBillingMo.
    var arrearsPreview = computeArrearsForNewBill_(accountNo, getCurrentBillingMonthYM_());
    zero.estimatedArrearsForNewBill = arrearsPreview.total;
    zero.arrearsBreakdown           = arrearsPreview.breakdown;

    // Same idea for the past-due surcharge.
    var surchargePreview = computePastDueSurchargeForNewBill_(accountNo, getCurrentBillingMonthYM_());
    zero.estimatedSurchargeForNewBill = surchargePreview.total;
    zero.surchargeBreakdown           = surchargePreview.breakdown;

    // Preview-side advance credits — uncapped (no billGross known yet at the
    // preview stage). handleAddBill applies the proper bill-bounded cap.
    var advancesPreview = computeAdvancesForNewBill_(accountNo, null);
    zero.estimatedAdvancesForNewBill = advancesPreview.total;
    zero.advancesBreakdown           = advancesPreview.breakdown;

    var sheet = getBillingSheet();
    if (sheet.getLastRow() <= 1) return jsonResponse(zero);

    var data = sheet.getDataRange().getValues();
    var h    = getHeaderMap(data[0]);

    var iAccountNo       = h["AccountNo"]       !== undefined ? h["AccountNo"]       : -1;
    var iMeterNo         = h["MeterNo"]         !== undefined ? h["MeterNo"]         : -1;
    var iArrears         = h["Arrears"]         !== undefined ? h["Arrears"]         : -1;
    var iSurcharges      = h["Surcharges"]      !== undefined ? h["Surcharges"]      : -1;
    var iInstallment     = h["Installment"]     !== undefined ? h["Installment"]     : -1;
    var iAdvances        = h["Advances"]        !== undefined ? h["Advances"]        : -1;
    var iDiscounts       = h["Discounts"]       !== undefined ? h["Discounts"]       : -1;
    var iPromoDiscount   = h["PromoDiscount"]   !== undefined ? h["PromoDiscount"]   : -1;
    var iBillingMonth    = h["BillingMonth"]    !== undefined ? h["BillingMonth"]    : -1;
    var iPayStatus       = h["PaymentStatus"]   !== undefined ? h["PaymentStatus"]   : -1;
    var iAmountPaid      = h["AmountPaid"]      !== undefined ? h["AmountPaid"]      : -1;
    var iBalance         = h["Balance"]         !== undefined ? h["Balance"]         : -1;
    var iSurchargeWaived = h["SurchargeWaived"] !== undefined ? h["SurchargeWaived"] : -1;
    var iDueDate         = h["DueDate"]         !== undefined ? h["DueDate"]         : -1;

    if (iAccountNo === -1 && iMeterNo === -1) {
      zero._note = "Billing sheet has no AccountNo or MeterNo column";
      return jsonResponse(zero);
    }

    for (var i = data.length - 1; i >= 1; i--) {
      var row     = data[i];
      var matchAcc = accountNo && iAccountNo >= 0 &&
                     row[iAccountNo].toString().trim().toLowerCase() === accountNo.toLowerCase();
      var matchMtr = meterNo && iMeterNo >= 0 &&
                     row[iMeterNo].toString().trim() === meterNo;

      if (!matchAcc && !matchMtr) continue;

      var payStatus = iPayStatus >= 0 ? row[iPayStatus].toString().trim().toUpperCase() : "UNPAID";
      if (payStatus === "PAID") continue;

      var baseInstallment = iInstallment >= 0 ? parseNumberSafe(row[iInstallment]) : 0;

      // Only carry the bill's manual Discounts to the new-bill preview when
      // the found bill is for the SAME billing month as newBillingMo.
      // A different-month bill's discount (especially a promo discount) must
      // not bleed into the new bill — it was specific to that prior bill.
      var rowBillingMo = iBillingMonth >= 0 ? normalizeBillingMonth(String(row[iBillingMonth] || "").trim()) : "";
      var isSameMonth  = rowBillingMo && newBillingMo && rowBillingMo === newBillingMo;
      var rawDiscounts = iDiscounts >= 0 ? parseNumberSafe(row[iDiscounts]) : 0;
      // For same-month bills, strip out any promo-only portion so only truly
      // manual discounts are shown (the promo will be recomputed server-side
      // via handleAddBill using the active promo for that month).
      var promoOnlyAmt = iPromoDiscount >= 0 ? parseNumberSafe(row[iPromoDiscount]) : 0;
      var manualDiscounts = Math.max(Math.round((rawDiscounts - promoOnlyAmt) * 100) / 100, 0);
      var effectiveDiscounts = isSameMonth ? manualDiscounts : 0;

      return jsonResponse({
        ok: true, success: true,
        arrears:         iArrears         >= 0 ? parseNumberSafe(row[iArrears])                    : 0,
        surcharges:      iSurcharges      >= 0 ? parseNumberSafe(row[iSurcharges])                 : 0,
        installment:     baseInstallment,
        advances:        iAdvances        >= 0 ? parseNumberSafe(row[iAdvances])                   : 0,
        discounts:       effectiveDiscounts,
        paymentStatus:   payStatus,
        amountPaid:      iAmountPaid      >= 0 ? parseNumberSafe(row[iAmountPaid])                 : 0,
        balance:         iBalance         >= 0 ? parseNumberSafe(row[iBalance])                    : 0,
        surchargeWaived: iSurchargeWaived >= 0 ? (row[iSurchargeWaived].toString().trim() || "NO") : "NO",
        dueDate:         iDueDate         >= 0 ? row[iDueDate].toString().trim()                   : "",
        totalPayablesBalance: payableSummary.totalBalance,
        customerPayables: payableSummary.rows,
        installmentDueThisMonth: zero.installmentDueThisMonth,
        installmentBreakdown:    zero.installmentBreakdown,
        referencePayables:       zero.referencePayables,
        futurePayablesBalance:   zero.futurePayablesBalance,
        estimatedArrearsForNewBill: zero.estimatedArrearsForNewBill,
        arrearsBreakdown:           zero.arrearsBreakdown,
        estimatedSurchargeForNewBill: zero.estimatedSurchargeForNewBill,
        surchargeBreakdown:           zero.surchargeBreakdown,
        estimatedAdvancesForNewBill:  zero.estimatedAdvancesForNewBill,
        advancesBreakdown:            zero.advancesBreakdown,
        newBillingMonth:              zero.newBillingMonth,
        activePromo:                  zero.activePromo
      });
    }
  } catch (ex) {
    zero._error = ex.message;
    return jsonResponse(zero);
  }

  return jsonResponse(zero);
}

// ============================================================
// BILLING — duplicate detection helpers
// ============================================================

function findExistingBillByReadingID(sheet, readingID) {
  if (!readingID) return null;
  var headers = readHeaders_(sheet);
  var h = getHeaderMap(headers);
  var iRid = h["ReadingID"] !== undefined ? h["ReadingID"] : -1;
  if (iRid === -1) return null;

  // ReadingID is unique per reading; scan the column bottom-up so a
  // (rare) duplicate still returns the latest, matching the original
  // bottom-up iteration semantics.
  // Original: read all cols then compare with .toString().trim() (case-sensitive).
  var rowNum = findRowByColumnEq_(sheet, iRid, readingID, { caseSensitive: true, lastOnly: true });
  if (rowNum < 0) return null;

  var iBillID = h["BillID"] !== undefined ? h["BillID"] : -1;
  var billID = "";
  if (iBillID >= 0) {
    billID = String(sheet.getRange(rowNum, iBillID + 1).getValue() || "").trim();
  }
  return { row: rowNum, BillID: billID };
}

function findExistingBillByAccountAndMonth(sheet, accountNo, billingMonth) {
  var headers = readHeaders_(sheet);
  var h = getHeaderMap(headers);
  var iAcct  = h["AccountNo"]    !== undefined ? h["AccountNo"]    : -1;
  var iMonth = h["BillingMonth"] !== undefined ? h["BillingMonth"] : -1;
  if (iAcct === -1 || iMonth === -1) return null;

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  // Read just the two key columns. For wide Billing sheets this is
  // dramatically smaller than getDataRange().getValues().
  var acctCol  = sheet.getRange(2, iAcct  + 1, lastRow - 1, 1).getValues();
  var monthCol = sheet.getRange(2, iMonth + 1, lastRow - 1, 1).getValues();
  var needleAcct = String(accountNo || "").trim().toLowerCase();
  var needleMonth = String(billingMonth || "");

  for (var i = acctCol.length - 1; i >= 0; i--) {
    var rowAcct = String(acctCol[i][0] == null ? "" : acctCol[i][0]).trim().toLowerCase();
    if (rowAcct !== needleAcct) continue;
    var rowMonth = normalizeBillingMonth(String(monthCol[i][0] == null ? "" : monthCol[i][0]).trim());
    if (rowMonth !== needleMonth) continue;

    var rowNum = i + 2;
    var iBillID = h["BillID"] !== undefined ? h["BillID"] : -1;
    var billID = iBillID >= 0
      ? String(sheet.getRange(rowNum, iBillID + 1).getValue() || "").trim()
      : "";
    return { row: rowNum, BillID: billID };
  }
  return null;
}

// ============================================================
// BILLING — handleAddBill
// Header-based, crash-safe. Sets PaymentStatus=UNPAID, Balance=TotalAmountDue.
// ============================================================

/**
 * Today's billing month in YYYY-MM. Used as the default newBillingMonth for
 * the getadjustments preview when the caller does not pass one explicitly.
 */
function getCurrentBillingMonthYM_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM");
}

/**
 * Format a canonical "YYYY-MM" key (e.g. "2026-04") as "YYYY-MonName"
 * (e.g. "2026-Apr") for display on receipts and the on-screen Adjustments
 * panel. Falls back to the raw value when it doesn't match the expected
 * shape. Preserves the YEAR-MONTH order the reader is used to seeing in
 * the BillingMonth field.
 */
function formatBillingMonthLabel_(canonical) {
  var s = String(canonical || "").trim();
  var m = s.match(/^(\d{4})-(\d{2})$/);
  if (!m) return s;
  var year = m[1];
  var monthIdx = parseInt(m[2], 10) - 1;
  var names = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  if (monthIdx < 0 || monthIdx > 11) return s;
  return year + "-" + names[monthIdx];
}

/**
 * Sum of open ARREARS-type CustomerPayables for an account, with the
 * itemized list. Excludes INSTALLMENT-plan rows (those are amortized via
 * computeInstallmentDueThisMonth_) and any row already PAID / CANCELLED /
 * VOID / ROLLED_INTO_BILL.
 *
 * Returns: { total: Number, items: [ {payableId, description, billingMonth, balance} ] }
 * Never throws.
 */
function sumOpenArrearsPayables_(accountNo) {
  var result = { total: 0, items: [] };
  accountNo = String(accountNo || "").trim();
  if (!accountNo) return result;

  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet || sheet.getLastRow() < 2) return result;

    var rows = getSheetRowsByAccountNo(sheet, accountNo);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var pType = String(row.PayableType || "").trim().toUpperCase();
      if (pType !== "ARREARS") continue;

      var plan = String(row.PaymentPlan || "").trim().toUpperCase();
      var monthlyDue = parseNumberSafe(row.MonthlyDue) || 0;
      // Only skip INSTALLMENT-plan ARREARS rows when they carry an active
      // monthly due — those are already charged via the Installment column.
      // Zero-monthlyDue rows have no other billing path and would be silently
      // dropped from both arrears and installment, so include them here.
      if (plan === "INSTALLMENT" && monthlyDue > 0.009) continue;

      var status = String(row.Status || "").trim().toUpperCase();
      if (status === "PAID" || status === "CANCELLED" || status === "VOID" ||
          status === "ROLLED_INTO_BILL") continue;

      var net  = parseNumberSafe(row.NetAmount)
              || parseNumberSafe(row.OriginalAmount)
              || parseNumberSafe(row.GrossAmount) || 0;
      var paid = parseNumberSafe(row.AmountPaid) || 0;
      var balance = parseNumberSafe(row.Balance);
      if (balance === null || isNaN(balance) || balance < 0) balance = Math.max(net - paid, 0);
      if (balance <= 0.009) continue;

      result.total += balance;
      result.items.push({
        payableId:    String(row.PayableID || "").trim(),
        description:  String(row.Description || row.ItemDescription || "").trim(),
        billingMonth: deriveArrearsMonthLabel_(row),
        balance:      Math.round(balance * 100) / 100
      });
    }
  } catch (ex) {
    Logger.log("sumOpenArrearsPayables_ error: " + ex.message);
  }
  result.total = Math.round(result.total * 100) / 100;
  return result;
}

/**
 * Pull "YYYY-MM" out of an ARREARS payable Description like "Arrears — 2026-04".
 * Returns "" if no month is found.
 */
function deriveArrearsMonthLabel_(row) {
  var desc = String((row && (row.Description || row.ItemDescription)) || "").trim();
  var m = desc.match(/(\d{4})[-\/](\d{2})/);
  if (m) return m[1] + "-" + m[2];
  return "";
}

/**
 * Server-authoritative Arrears for a new bill, with per-source breakdown.
 *
 * Sources counted (mutually exclusive, no double-counting):
 *   1. The single most-recent UNPAID Billing row whose BillingMonth is
 *      strictly earlier than newBillingMonth. Its Balance already rolls up
 *      every prior month's Arrears, so summing all unpaid rows would
 *      double-count. (The earlier rows still sit on the sheet for audit.)
 *   2. Sum of open ARREARS-type CustomerPayables (PaymentPlan != INSTALLMENT,
 *      Status not in PAID/CANCELLED/VOID/ROLLED_INTO_BILL). These are
 *      typically migration artefacts; handleAddBill marks them
 *      ROLLED_INTO_BILL once a new bill consumes them.
 *
 * Returns: { total: Number (rounded 2dp), breakdown: [ ...items ] }
 * Each breakdown item:
 *   { source: "BILLING_ROW" | "ARREARS_PAYABLE",
 *     label, balance,
 *     [billId | payableId], billingMonth, [description] }
 *
 * Never throws — returns {total:0, breakdown:[]} on any read failure.
 * The caller is responsible for using this value instead of trusting body.Arrears.
 */
/**
 * Sum of InstallmentAmount across all Sales rows recorded against a BillID.
 * This is the amount of money the customer has actually paid that was
 * explicitly tagged as covering the bill's Installment line.
 *
 * Returns a non-negative Number rounded to 2 decimals. Never throws.
 * Returns 0 when:
 *   - The Sales sheet is missing or has no rows
 *   - The legacy Sales sheet doesn't have an InstallmentAmount column
 *   - No payment for this BillID has been tagged with InstallmentAmount > 0
 *
 * Used by computeArrearsForNewBill_ to avoid double-billing the unpaid
 * installment portion of a prior bill (once as Arrears, again as Installment
 * This Month). See its BILLING_ROW branch for the subtraction.
 */
function paidTowardInstallmentForBill_(billId) {
  var bid = String(billId || "").trim();
  if (!bid) return 0;

  try {
    var sheet = getWebSalesSheet();
    if (!sheet || sheet.getLastRow() < 2) return 0;
    var data = sheet.getDataRange().getValues();
    if (data.length < 2) return 0;

    var headers = data[0].map(function (h) { return String(h || "").trim(); });
    var iBill    = findHeaderIndex(headers, ["BillID", "Bill ID"]);
    var iInstall = findHeaderIndex(headers, ["InstallmentAmount"]);
    if (iBill < 0 || iInstall < 0) return 0;

    var canonicalTarget = toCanonical(bid);
    var total = 0;
    for (var i = 1; i < data.length; i++) {
      var rowBill = String(data[i][iBill] || "").trim();
      if (!rowBill || toCanonical(rowBill) !== canonicalTarget) continue;
      var amt = parseAmount(data[i][iInstall]);
      if (amt && amt > 0) total += amt;
    }
    return Math.round(total * 100) / 100;
  } catch (ex) {
    Logger.log("paidTowardInstallmentForBill_ error for " + bid + ": " + ex.message);
    return 0;
  }
}

function computeArrearsForNewBill_(accountNo, newBillingMonth) {
  var result = { total: 0, breakdown: [] };
  var account = String(accountNo || "").trim();
  var newMonth = normalizeBillingMonth(newBillingMonth);
  if (!account || !newMonth) return result;

  try {
    // (1) Latest unpaid prior Billing row
    var sheet = getBillingSheet();
    if (sheet && sheet.getLastRow() >= 2) {
      var data = sheet.getDataRange().getValues();
      var h = getHeaderMap(data[0]);

      var iAcct       = h["AccountNo"]      !== undefined ? h["AccountNo"]      : -1;
      var iMonth      = h["BillingMonth"]   !== undefined ? h["BillingMonth"]   : -1;
      var iPayStatus  = h["PaymentStatus"]  !== undefined ? h["PaymentStatus"]  : -1;
      var iBalance    = h["Balance"]        !== undefined ? h["Balance"]        : -1;
      var iTotalDue   = h["TotalAmountDue"] !== undefined ? h["TotalAmountDue"] : -1;
      var iAmtPaid    = h["AmountPaid"]     !== undefined ? h["AmountPaid"]     : -1;
      var iBillId     = h["BillID"]         !== undefined ? h["BillID"]         : -1;
      var iInstall    = h["Installment"]    !== undefined ? h["Installment"]    : -1;

      if (iAcct >= 0 && iMonth >= 0) {
        var newMonthKey = String(newMonth).trim();
        var latest = null;

        for (var i = 1; i < data.length; i++) {
          var row = data[i];
          var rowAcct = String(row[iAcct] || "").trim();
          if (rowAcct.toLowerCase() !== account.toLowerCase()) continue;

          var rowMonth = normalizeBillingMonth(row[iMonth]);
          if (!rowMonth || rowMonth >= newMonthKey) continue;

          var status = iPayStatus >= 0 ? String(row[iPayStatus] || "").trim().toUpperCase() : "";
          if (status === "PAID") continue;

          var balance = iBalance >= 0 ? parseNumberSafe(row[iBalance]) : null;
          if (balance === null || isNaN(balance) || balance <= 0) {
            var due  = iTotalDue >= 0 ? parseNumberSafe(row[iTotalDue]) : 0;
            var paid = iAmtPaid  >= 0 ? parseNumberSafe(row[iAmtPaid])  : 0;
            balance = Math.max(due - paid, 0);
          }
          if (balance <= 0.009) continue;

          if (!latest || rowMonth > latest.billingMonth) {
            latest = {
              billingMonth:    rowMonth,
              billId:          iBillId  >= 0 ? String(row[iBillId] || "").trim() : "",
              balance:         Math.round(balance * 100) / 100,
              installmentLine: iInstall >= 0 ? (parseNumberSafe(row[iInstall]) || 0) : 0
            };
          }
        }

        if (latest) {
          // Subtract the unpaid INSTALLMENT portion of the prior bill from the
          // rolled-into-arrears amount. That portion is already re-charged on
          // the new bill via the Installment column (computeInstallmentDueThisMonth_
          // reads it from the still-open CustomerPayables INSTALLMENT plan).
          // Without this subtraction the customer is double-billed: once as
          // Arrears and again as Installment This Month.
          var paidInstall = latest.billId
            ? paidTowardInstallmentForBill_(latest.billId)
            : 0;
          var unpaidInstallment = Math.max(
            Math.round((latest.installmentLine - paidInstall) * 100) / 100,
            0
          );
          var arrearsPortion = Math.max(
            Math.round((latest.balance - unpaidInstallment) * 100) / 100,
            0
          );

          if (arrearsPortion > 0.009) {
            result.total += arrearsPortion;
            result.breakdown.push({
              source:                "BILLING_ROW",
              label:                 formatBillingMonthLabel_(latest.billingMonth) + " Bill",
              billId:                latest.billId,
              billingMonth:          latest.billingMonth,
              balance:               arrearsPortion,
              priorBillBalance:      latest.balance,
              priorInstallmentLine:  latest.installmentLine,
              priorInstallmentPaid:  Math.round(paidInstall * 100) / 100,
              unpaidInstallmentPortion: unpaidInstallment
            });
          } else {
            // Rolled-but-zero — record for audit so the rollover still marks
            // the prior bill ROLLED_INTO_BILL (everything was installment).
            result.breakdown.push({
              source:                "BILLING_ROW",
              label:                 formatBillingMonthLabel_(latest.billingMonth) + " Bill (installment-only — re-billed via Installment column)",
              billId:                latest.billId,
              billingMonth:          latest.billingMonth,
              balance:               0,
              priorBillBalance:      latest.balance,
              priorInstallmentLine:  latest.installmentLine,
              priorInstallmentPaid:  Math.round(paidInstall * 100) / 100,
              unpaidInstallmentPortion: unpaidInstallment
            });
          }
        }
      }
    }

    // (2) Open ARREARS-type CustomerPayables
    var arrearsPayables = sumOpenArrearsPayables_(account);
    result.total += arrearsPayables.total;
    for (var j = 0; j < arrearsPayables.items.length; j++) {
      var ap = arrearsPayables.items[j];
      var label = ap.billingMonth
        ? "Migrated arrears (" + formatBillingMonthLabel_(ap.billingMonth) + ")"
        : "Migrated arrears";
      result.breakdown.push({
        source:       "ARREARS_PAYABLE",
        label:        label,
        payableId:    ap.payableId,
        description:  ap.description,
        billingMonth: ap.billingMonth,
        balance:      ap.balance
      });
    }

    result.total = Math.round(result.total * 100) / 100;
  } catch (ex) {
    Logger.log("computeArrearsForNewBill_ error: " + ex.message);
  }
  return result;
}

/**
 * Penalty rate applied to past-due unpaid prior obligations rolled into a new
 * bill. Matches the forward-looking penalty rate shown as "AMOUNT AFTER DUE
 * DATE" on the SOA receipt.
 */
var PAST_DUE_SURCHARGE_RATE = 0.10;

/**
 * Late-payment penalty rate applied at cashier time when payment is made
 * AFTER the bill's DueDate. Mirrors the "AMOUNT AFTER DUE DATE" figure on
 * the SOA receipt: 10% of (CurrentAmount + Arrears + Surcharges) — the
 * Installment portion is excluded so amortization isn't penalised.
 */
var LATE_PAYMENT_PENALTY_RATE = 0.10;

/**
 * Compute the late-payment penalty for a bill row if the reference date
 * is strictly after the bill's DueDate. Returns 0 when not past-due, when
 * the bill has SurchargeWaived=YES, or when key fields are missing.
 *
 * Base = (CurrentAmount + Arrears + Surcharges) − Discounts  (Installment excluded).
 * Discounts reduce the net obligation and must not be penalised.
 *
 * @param {Object} billSnapshot — already-parsed bill fields:
 *   { dueDate, currentAmount, arrears, surcharges, discounts, surchargeWaived }
 * @param {Date|String} reference — payment date (defaults to now)
 * @return {{ amount:Number, base:Number, applicable:Boolean, reason:String }}
 */
function computeLatePenaltyForBill_(billSnapshot, reference) {
  var out = { amount: 0, base: 0, applicable: false, reason: "" };
  if (!billSnapshot) { out.reason = "no-bill"; return out; }

  // SurchargeWaived also waives the forward-looking late penalty — it's the
  // same "this customer is excused from past-due fees" intent.
  if (String(billSnapshot.surchargeWaived || "").trim().toUpperCase() === "YES") {
    out.reason = "waived"; return out;
  }

  if (!billSnapshot.dueDate) { out.reason = "no-duedate"; return out; }
  if (!isDatePast_(billSnapshot.dueDate, reference)) {
    out.reason = "not-past-due"; return out;
  }

  var current    = parseNumberSafe(billSnapshot.currentAmount) || 0;
  var arrears    = parseNumberSafe(billSnapshot.arrears)       || 0;
  var surcharges = parseNumberSafe(billSnapshot.surcharges)    || 0;
  var discounts  = parseNumberSafe(billSnapshot.discounts)     || 0;
  var base = Math.max(current + arrears + surcharges - discounts, 0);
  if (base <= 0) { out.reason = "zero-base"; return out; }

  out.base = Math.round(base * 100) / 100;
  out.amount = Math.round(base * LATE_PAYMENT_PENALTY_RATE * 100) / 100;
  out.applicable = out.amount > 0;
  if (!out.applicable) out.reason = "zero-penalty";
  return out;
}

/**
 * Lock the late penalty onto a Billing row exactly once. If the row already
 * has a non-empty LatePenaltyAppliedAt or LatePenaltyWaived value, returns
 * the stored amount (with locked=true) and does NOT recompute. Otherwise
 * computes against the bill snapshot, writes the four LatePenalty* columns,
 * and returns the freshly-locked figure.
 *
 * Honors a cashier waive request: when waiveRequested is true and the
 * penalty has NOT yet been locked, the row is marked LatePenaltyWaived=YES
 * with the cashier's id, LatePenalty stays 0, and amount returned is 0.
 *
 * @param {Sheet}    billingSheet
 * @param {Number}   rowNumber          1-based sheet row
 * @param {Object}   billSnapshot       see computeLatePenaltyForBill_
 * @param {Date}     paymentDate
 * @param {Boolean}  waiveRequested
 * @param {String}   cashierId
 * @return {{ amount:Number, base:Number, locked:Boolean, waived:Boolean, alreadyApplied:Boolean }}
 */
function applyLatePenaltyIfNeeded_(billingSheet, rowNumber, billSnapshot,
                                   paymentDate, waiveRequested, cashierId) {
  var out = { amount: 0, base: 0, locked: false, waived: false, alreadyApplied: false };
  if (!billingSheet || !rowNumber || rowNumber < 2) return out;

  ensureBillingHeaders_();

  var headers = billingSheet.getRange(1, 1, 1, billingSheet.getLastColumn()).getValues()[0]
                            .map(function(h){ return String(h || "").trim(); });
  var iPenalty   = findHeaderIndex(headers, ["LatePenalty"]);
  var iBase      = findHeaderIndex(headers, ["LatePenaltyBase"]);
  var iAppliedAt = findHeaderIndex(headers, ["LatePenaltyAppliedAt"]);
  var iWaived    = findHeaderIndex(headers, ["LatePenaltyWaived"]);
  var iWaivedBy  = findHeaderIndex(headers, ["LatePenaltyWaivedBy"]);

  if (iPenalty < 0 || iAppliedAt < 0 || iWaived < 0) {
    // Schema migration didn't take — log and bail out without throwing
    // (cashier flow must keep working even if the columns aren't there yet).
    Logger.log("applyLatePenaltyIfNeeded_: late-penalty columns missing on Billing sheet");
    return out;
  }

  var existingRow = billingSheet.getRange(rowNumber, 1, 1, billingSheet.getLastColumn()).getValues()[0];
  var existingPenalty = parseNumberSafe(existingRow[iPenalty]) || 0;
  var existingApplied = String(existingRow[iAppliedAt] || "").trim();
  var existingWaived  = String(existingRow[iWaived]    || "").trim().toUpperCase();

  // Already locked → never recompute, just report what's there.
  if (existingApplied || existingWaived === "YES" || existingPenalty > 0) {
    out.alreadyApplied = true;
    out.locked = true;
    out.amount = existingPenalty;
    out.base   = iBase >= 0 ? (parseNumberSafe(existingRow[iBase]) || 0) : 0;
    out.waived = existingWaived === "YES";
    return out;
  }

  // First touch: compute now.
  var penalty = computeLatePenaltyForBill_(billSnapshot, paymentDate);
  var stamp = Utilities.formatDate(paymentDate || new Date(),
                                   Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

  if (waiveRequested && penalty.applicable) {
    billingSheet.getRange(rowNumber, iPenalty   + 1).setValue(0);
    if (iBase     >= 0) billingSheet.getRange(rowNumber, iBase      + 1).setValue(penalty.base);
    billingSheet.getRange(rowNumber, iAppliedAt + 1).setValue(stamp);
    billingSheet.getRange(rowNumber, iWaived    + 1).setValue("YES");
    if (iWaivedBy >= 0) billingSheet.getRange(rowNumber, iWaivedBy  + 1).setValue(String(cashierId || ""));
    out.amount = 0; out.base = penalty.base; out.locked = true; out.waived = true;
    return out;
  }

  if (!penalty.applicable) {
    // No penalty due — don't dirty the row.
    return out;
  }

  billingSheet.getRange(rowNumber, iPenalty   + 1).setValue(penalty.amount);
  if (iBase     >= 0) billingSheet.getRange(rowNumber, iBase      + 1).setValue(penalty.base);
  billingSheet.getRange(rowNumber, iAppliedAt + 1).setValue(stamp);
  billingSheet.getRange(rowNumber, iWaived    + 1).setValue("NO");
  if (iWaivedBy >= 0) billingSheet.getRange(rowNumber, iWaivedBy  + 1).setValue("");

  out.amount = penalty.amount;
  out.base   = penalty.base;
  out.locked = true;
  return out;
}

/**
 * Read the already-locked late penalty from a bill row (read-only helper —
 * never writes, never computes). Used by preview endpoints and the daily
 * summary aggregator. Returns 0 if columns missing or never locked.
 */
function getLockedLatePenaltyForRow_(billingSheet, rowNumber) {
  var out = { amount: 0, base: 0, waived: false, appliedAt: "" };
  if (!billingSheet || rowNumber < 2) return out;
  var headers = billingSheet.getRange(1, 1, 1, billingSheet.getLastColumn()).getValues()[0]
                            .map(function(h){ return String(h || "").trim(); });
  var iPenalty   = findHeaderIndex(headers, ["LatePenalty"]);
  var iBase      = findHeaderIndex(headers, ["LatePenaltyBase"]);
  var iAppliedAt = findHeaderIndex(headers, ["LatePenaltyAppliedAt"]);
  var iWaived    = findHeaderIndex(headers, ["LatePenaltyWaived"]);
  if (iPenalty < 0) return out;
  var row = billingSheet.getRange(rowNumber, 1, 1, billingSheet.getLastColumn()).getValues()[0];
  out.amount    = parseNumberSafe(row[iPenalty]) || 0;
  out.base      = iBase      >= 0 ? (parseNumberSafe(row[iBase]) || 0) : 0;
  out.appliedAt = iAppliedAt >= 0 ? String(row[iAppliedAt] || "").trim() : "";
  out.waived    = iWaived    >= 0 ? String(row[iWaived]    || "").trim().toUpperCase() === "YES" : false;
  return out;
}

/**
 * Server-authoritative past-due surcharge for a new bill, with per-source
 * breakdown.
 *
 * Sources counted (the SAME items computeArrearsForNewBill_ rolls into the
 * new bill's Arrears column, charged at PAST_DUE_SURCHARGE_RATE):
 *   1. Latest unpaid prior Billing row — only if today > DueDate AND
 *      SurchargeWaived != "YES". Uses the row's Balance as the base.
 *   2. Every open ARREARS-type CustomerPayables row (Status not
 *      PAID/CANCELLED/VOID/ROLLED_INTO_BILL; INSTALLMENT-plan rows are only
 *      excluded when MonthlyDue > 0 — zero-monthly-due rows are included so
 *      they are not silently dropped). Uses each row's Balance as base.
 *
 * Returns: { total: Number (rounded 2dp), breakdown: [ ...items ] }
 * Each breakdown item:
 *   { source, label, base, rate, amount,
 *     [billId | payableId], billingMonth }
 *
 * Never throws — returns {total:0, breakdown:[]} on any read failure.
 */
function computePastDueSurchargeForNewBill_(accountNo, newBillingMonth) {
  var result = { total: 0, breakdown: [] };
  var account = String(accountNo || "").trim();
  var newMonth = normalizeBillingMonth(newBillingMonth);
  if (!account || !newMonth) return result;

  var today = new Date();

  try {
    // (1) Latest unpaid prior Billing row — penalty only if past DueDate and
    // not waived. Mirrors the row-selection logic in computeArrearsForNewBill_
    // so the surcharge always pairs with the arrears it sits next to.
    var sheet = getBillingSheet();
    if (sheet && sheet.getLastRow() >= 2) {
      var data = sheet.getDataRange().getValues();
      var h = getHeaderMap(data[0]);

      var iAcct           = h["AccountNo"]       !== undefined ? h["AccountNo"]       : -1;
      var iMonth          = h["BillingMonth"]    !== undefined ? h["BillingMonth"]    : -1;
      var iPayStatus      = h["PaymentStatus"]   !== undefined ? h["PaymentStatus"]   : -1;
      var iBalance        = h["Balance"]         !== undefined ? h["Balance"]         : -1;
      var iTotalDue       = h["TotalAmountDue"]  !== undefined ? h["TotalAmountDue"]  : -1;
      var iAmtPaid        = h["AmountPaid"]      !== undefined ? h["AmountPaid"]      : -1;
      var iBillId         = h["BillID"]          !== undefined ? h["BillID"]          : -1;
      var iDueDate        = h["DueDate"]         !== undefined ? h["DueDate"]         : -1;
      var iSurchargeWaived = h["SurchargeWaived"] !== undefined ? h["SurchargeWaived"] : -1;

      if (iAcct >= 0 && iMonth >= 0) {
        var newMonthKey = String(newMonth).trim();
        var latest = null;

        for (var i = 1; i < data.length; i++) {
          var row = data[i];
          var rowAcct = String(row[iAcct] || "").trim();
          if (rowAcct.toLowerCase() !== account.toLowerCase()) continue;

          var rowMonth = normalizeBillingMonth(row[iMonth]);
          if (!rowMonth || rowMonth >= newMonthKey) continue;

          var status = iPayStatus >= 0 ? String(row[iPayStatus] || "").trim().toUpperCase() : "";
          if (status === "PAID") continue;

          var balance = iBalance >= 0 ? parseNumberSafe(row[iBalance]) : null;
          if (balance === null || isNaN(balance) || balance <= 0) {
            var due  = iTotalDue >= 0 ? parseNumberSafe(row[iTotalDue]) : 0;
            var paid = iAmtPaid  >= 0 ? parseNumberSafe(row[iAmtPaid])  : 0;
            balance = Math.max(due - paid, 0);
          }
          if (balance <= 0.009) continue;

          if (!latest || rowMonth > latest.billingMonth) {
            latest = {
              billingMonth:    rowMonth,
              billId:          iBillId         >= 0 ? String(row[iBillId]   || "").trim() : "",
              balance:         Math.round(balance * 100) / 100,
              dueDate:         iDueDate        >= 0 ? row[iDueDate] : "",
              surchargeWaived: iSurchargeWaived >= 0 ? String(row[iSurchargeWaived] || "").trim().toUpperCase() : "NO"
            };
          }
        }

        if (latest) {
          var waived = (latest.surchargeWaived === "YES");
          // A prior Billing row that's still unpaid when we cut a NEW bill in
          // a later month is past-due by definition — a full billing cycle has
          // elapsed since it was issued. If DueDate is present we honour it
          // (so a bill in the same calendar month with a future DueDate is
          // not penalised), but a missing/unparseable DueDate falls back to
          // "past-due" so migrated rows (which often lack DueDate) still get
          // the penalty.
          var hasParseableDueDate = !!latest.dueDate &&
                                    (Object.prototype.toString.call(latest.dueDate) === "[object Date]"
                                       ? !isNaN(latest.dueDate.getTime())
                                       : String(latest.dueDate).trim().length > 0);
          var pastDue = hasParseableDueDate
            ? isDatePast_(latest.dueDate, today)
            : true;
          if (!waived && pastDue) {
            var amt = Math.round(latest.balance * PAST_DUE_SURCHARGE_RATE * 100) / 100;
            if (amt > 0.009) {
              result.total += amt;
              result.breakdown.push({
                source:       "BILLING_ROW",
                label:        formatBillingMonthLabel_(latest.billingMonth) + " Bill",
                billId:       latest.billId,
                billingMonth: latest.billingMonth,
                base:         latest.balance,
                rate:         PAST_DUE_SURCHARGE_RATE,
                amount:       amt
              });
            }
          }
        }
      }
    }

    // (2) Open ARREARS-type CustomerPayables — treated as past-due since they
    // represent existing arrears (migrated or otherwise unrolled).
    var arrearsPayables = sumOpenArrearsPayables_(account);
    for (var j = 0; j < arrearsPayables.items.length; j++) {
      var ap = arrearsPayables.items[j];
      var apAmt = Math.round(ap.balance * PAST_DUE_SURCHARGE_RATE * 100) / 100;
      if (apAmt <= 0.009) continue;
      result.total += apAmt;
      var label = ap.billingMonth
        ? "Migrated arrears (" + formatBillingMonthLabel_(ap.billingMonth) + ")"
        : "Migrated arrears";
      result.breakdown.push({
        source:       "ARREARS_PAYABLE",
        label:        label,
        payableId:    ap.payableId,
        billingMonth: ap.billingMonth,
        base:         ap.balance,
        rate:         PAST_DUE_SURCHARGE_RATE,
        amount:       apAmt
      });
    }

    result.total = Math.round(result.total * 100) / 100;
  } catch (ex) {
    Logger.log("computePastDueSurchargeForNewBill_ error: " + ex.message);
  }
  return result;
}

/**
 * Return true when [dueDateCell] (Date object or parsable string) is strictly
 * before [reference] (defaults to today). Empty / unparsable values return false
 * — i.e., no due date means no past-due penalty.
 */
function isDatePast_(dueDateCell, reference) {
  if (!dueDateCell) return false;
  var ref = reference instanceof Date ? reference : new Date();
  var d;
  if (Object.prototype.toString.call(dueDateCell) === "[object Date]" &&
      !isNaN(dueDateCell.getTime())) {
    d = dueDateCell;
  } else {
    var s = String(dueDateCell).trim();
    if (!s) return false;
    d = new Date(s);
    if (isNaN(d.getTime())) {
      // Try MM/dd/yyyy explicitly (the mobile app stores due dates that way).
      var m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
      if (m) d = new Date(parseInt(m[3], 10), parseInt(m[1], 10) - 1, parseInt(m[2], 10));
    }
    if (isNaN(d.getTime())) return false;
  }
  // Compare date-only (ignore HH:MM): "past due" means yesterday or earlier.
  var refMid = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate());
  var dMid   = new Date(d.getFullYear(),   d.getMonth(),   d.getDate());
  return dMid.getTime() < refMid.getTime();
}

/**
 * Mark a list of ARREARS-type CustomerPayables rows as ROLLED_INTO_BILL.
 * Called from handleAddBill after the new bill is appended, so the rolled
 * amounts won't be counted again on next month's arrears.
 *
 * Sets Balance=0, Status="ROLLED_INTO_BILL", and appends a Remarks note
 * referencing the new BillID. AmountPaid is left alone (no money was
 * received — the obligation was transferred into a new Billing row).
 *
 * Never throws.
 */
function markArrearsPayablesRolledIntoBill_(payableIds, billID) {
  if (!payableIds || payableIds.length === 0) return;
  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet || sheet.getLastRow() < 2) return;
    var data = sheet.getDataRange().getValues();
    var headers = data[0];

    var iId = -1, iStatus = -1, iBalance = -1, iRemarks = -1;
    for (var j = 0; j < headers.length; j++) {
      var name = String(headers[j] || "").trim();
      if (name === "PayableID") iId = j;
      else if (name === "Status")  iStatus = j;
      else if (name === "Balance") iBalance = j;
      else if (name === "Remarks") iRemarks = j;
    }
    if (iId < 0) return;

    var idSet = {};
    for (var k = 0; k < payableIds.length; k++) {
      var pid = String(payableIds[k] || "").trim();
      if (pid) idSet[pid] = true;
    }
    var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

    for (var i = 1; i < data.length; i++) {
      var pidRow = String(data[i][iId] || "").trim();
      if (!idSet[pidRow]) continue;
      var rowNum = i + 1; // 1-based
      if (iStatus  >= 0) sheet.getRange(rowNum, iStatus  + 1).setValue("ROLLED_INTO_BILL");
      if (iBalance >= 0) sheet.getRange(rowNum, iBalance + 1).setValue(0);
      if (iRemarks >= 0) {
        var existing = String(data[i][iRemarks] || "").trim();
        var note = "Rolled into " + billID + " on " + stamp;
        sheet.getRange(rowNum, iRemarks + 1).setValue(existing ? (existing + " | " + note) : note);
      }
    }
  } catch (ex) {
    Logger.log("markArrearsPayablesRolledIntoBill_ error: " + ex.message);
  }
}

/**
 * Available pipe-hose / installation advance credits for a customer.
 *
 * Filters CustomerPayables to:
 *   PayableType   = ADVANCE_PAYMENT
 *   Status        = PAID            (HELD = still locked, APPLIED_TO_BILL = already consumed)
 *   AmountPaid    > 0               (only real cash credits)
 *
 * Returns: { total: Number (2dp), items: [ ...rowDescriptors ] }
 *   item = { payableId, description, amount, createdDate }
 *
 * Items are sorted by CreatedDate ascending so the oldest credit is consumed
 * first. Never throws — returns { total: 0, items: [] } on any read failure.
 */
function sumAvailableAdvancePayments_(accountNo) {
  var result = { total: 0, items: [] };
  accountNo = String(accountNo || "").trim();
  if (!accountNo) return result;

  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet || sheet.getLastRow() < 2) return result;

    var rows = getSheetRowsByAccountNo(sheet, accountNo);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var pType = String(row.PayableType || "").trim().toUpperCase();
      if (pType !== "ADVANCE_PAYMENT") continue;

      var status = String(row.Status || "").trim().toUpperCase();
      // PAID = credit unlocked and available. HELD = still locked.
      // APPLIED_TO_BILL / CANCELLED / VOID = already consumed or revoked.
      if (status !== PAYABLE_STATUS_PAID) continue;

      var paid = parseNumberSafe(row.AmountPaid) || 0;
      // Track how much of THIS row has already been consumed by previous
      // bills. Column may be missing on legacy rows — defaults to 0.
      var applied = parseNumberSafe(row.AmountAppliedToBill) || 0;
      var available = Math.max(Math.round((paid - applied) * 100) / 100, 0);
      if (available <= 0.009) continue;

      result.total += available;
      result.items.push({
        payableId:        String(row.PayableID || "").trim(),
        description:      String(row.Description || row.ItemDescription || "").trim(),
        amount:           available,
        originalAmount:   Math.round(paid * 100) / 100,
        alreadyApplied:   Math.round(applied * 100) / 100,
        createdDate:      String(row.CreatedDate || "").trim()
      });
    }

    // Oldest credit first (deterministic consumption order).
    result.items.sort(function(a, b) {
      var ca = a.createdDate || "";
      var cb = b.createdDate || "";
      if (ca < cb) return -1;
      if (ca > cb) return 1;
      return 0;
    });

    result.total = Math.round(result.total * 100) / 100;
  } catch (ex) {
    Logger.log("sumAvailableAdvancePayments_ error: " + ex.message);
  }
  return result;
}

/**
 * Pick which available advance credits to consume against a NEW bill.
 *
 * Strategy ("no partial consumption" — greedy fit, oldest first):
 *   Walk the available items oldest-first. For each item, if its full amount
 *   fits inside the remaining cap (billGross - already-consumed), consume it
 *   in full. Otherwise skip it (leave for a later, bigger bill). Items are
 *   never split.
 *
 *   When billGrossOrNull is null (preview / getadjustments path), no cap is
 *   applied — the full credit pool is reported. handleAddBill always passes
 *   the real billGross so the saved value stays bill-bounded.
 *
 * Returns: {
 *   total:               Number (2dp, sum of consumed),
 *   breakdown:           [ { source, label, payableId, amount, description } ],
 *   consumedPayableIds:  [ <PayableID>, ... ]   // for markAdvancePaymentsAppliedToBill_
 * }
 */
function computeAdvancesForNewBill_(accountNo, billGrossOrNull) {
  // Each entry in consumedDetails is { payableId, appliedAmount, fullyConsumed }
  // so markAdvancePaymentsAppliedToBill_ knows how much to add to each row's
  // AmountAppliedToBill column and whether to flip Status to APPLIED_TO_BILL.
  // consumedPayableIds is retained for backward compatibility (= the IDs of
  // entries that were fully consumed).
  var result = {
    total: 0,
    breakdown: [],
    consumedDetails: [],
    consumedPayableIds: []
  };
  var account = String(accountNo || "").trim();
  if (!account) return result;

  try {
    var pool = sumAvailableAdvancePayments_(account);
    if (!pool.items.length) return result;

    var cap = (billGrossOrNull === null || billGrossOrNull === undefined)
      ? Number.POSITIVE_INFINITY
      : Math.max(parseNumberSafe(billGrossOrNull) || 0, 0);

    var consumed = 0;
    for (var i = 0; i < pool.items.length; i++) {
      var item = pool.items[i];
      var remaining = Math.max(Math.round((cap - consumed) * 100) / 100, 0);
      if (remaining <= 0.009) break;

      // Partial consumption: take as much of this credit as the bill can use,
      // leaving the leftover available for the next bill. Status only flips
      // to APPLIED_TO_BILL once the entire credit is used up.
      var applied = Math.min(item.amount, remaining);
      applied = Math.round(applied * 100) / 100;
      if (applied <= 0.009) continue;

      consumed += applied;
      var fullyConsumed = (applied + 0.0001 >= item.amount);
      var remainingAfter = fullyConsumed
        ? 0
        : Math.max(Math.round((item.amount - applied) * 100) / 100, 0);

      // Receipt label resolution:
      //   1) Pipe-hose installation credit keeps its short canonical label
      //      so the verbose system-generated Description ("Pipe hose
      //      unavailable at installation — ₱250 credit redeemable on first
      //      water bill") doesn't flood the receipt.
      //   2) Every other ADVANCE_PAYMENT row prints its Description
      //      verbatim, so manually-entered credits like "Goodwill credit"
      //      or "Refund advance" surface their own label.
      //   3) Blank Description → generic "Advance credit" fallback.
      var desc = String(item.description || "").trim();
      var descLower = desc.toLowerCase();
      var label;
      if (descLower.indexOf("pipe hose") >= 0 || descLower.indexOf("pipe-hose") >= 0) {
        label = "Pipe-hose credit";
      } else if (desc) {
        label = desc;
      } else {
        label = "Advance credit";
      }

      result.breakdown.push({
        source:         "ADVANCE_PAYMENT",
        label:          label,
        payableId:      item.payableId,
        description:    desc,
        amount:         applied,
        originalAmount: item.amount,
        remainingAfter: remainingAfter,
        fullyConsumed:  fullyConsumed
      });
      result.consumedDetails.push({
        payableId:      item.payableId,
        appliedAmount:  applied,
        fullyConsumed:  fullyConsumed
      });
      if (fullyConsumed) result.consumedPayableIds.push(item.payableId);
    }

    result.total = Math.round(consumed * 100) / 100;
  } catch (ex) {
    Logger.log("computeAdvancesForNewBill_ error: " + ex.message);
  }
  return result;
}

/**
 * Mark ADVANCE_PAYMENT rows as consumed (in part or in full) by a new water
 * bill. Mirrors markArrearsPayablesRolledIntoBill_ but supports partial
 * consumption — leftover credit stays available for the next bill.
 *
 * `details` is the array returned by computeAdvancesForNewBill_().consumedDetails,
 * each shaped { payableId, appliedAmount, fullyConsumed }.
 *
 * For each matching row:
 *   - AmountAppliedToBill += appliedAmount   (creates a running tally)
 *   - Remarks appends "Applied to BILL-X on <date> — ₱N this bill, ₱M remaining"
 *   - If fullyConsumed: Status → APPLIED_TO_BILL  (row becomes terminal)
 *   - Otherwise: Status stays PAID and the leftover surfaces on the next bill.
 *
 * AmountPaid and Balance are LEFT ALONE — they record cash flow, not the
 * applied-against-bill tally.
 *
 * Without this, the same credit would be applied again on the next bill.
 */
function markAdvancePaymentsAppliedToBill_(details, billID) {
  if (!details || details.length === 0) return;
  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet || sheet.getLastRow() < 2) return;
    var data = sheet.getDataRange().getValues();
    var headers = data[0];

    var iId = -1, iStatus = -1, iRemarks = -1, iPaid = -1, iApplied = -1;
    for (var j = 0; j < headers.length; j++) {
      var name = String(headers[j] || "").trim();
      if (name === "PayableID")           iId      = j;
      else if (name === "Status")         iStatus  = j;
      else if (name === "Remarks")        iRemarks = j;
      else if (name === "AmountPaid")     iPaid    = j;
      else if (name === "AmountAppliedToBill") iApplied = j;
    }
    if (iId < 0) return;

    // Index details by payableId.
    var detailMap = {};
    for (var k = 0; k < details.length; k++) {
      var d = details[k];
      var pid = String((d && d.payableId) || "").trim();
      if (!pid) continue;
      var amt = parseNumberSafe(d.appliedAmount) || 0;
      if (amt <= 0.009) continue;
      detailMap[pid] = {
        appliedAmount: Math.round(amt * 100) / 100,
        fullyConsumed: d.fullyConsumed === true
      };
    }

    var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

    for (var i = 1; i < data.length; i++) {
      var pidRow = String(data[i][iId] || "").trim();
      var det = detailMap[pidRow];
      if (!det) continue;
      var rowNum = i + 1; // 1-based

      // Increment the running tally so the row knows how much of its credit
      // has been consumed across all bills (not just this one).
      var prevApplied = iApplied >= 0 ? (parseNumberSafe(data[i][iApplied]) || 0) : 0;
      var newApplied  = Math.round((prevApplied + det.appliedAmount) * 100) / 100;
      if (iApplied >= 0) sheet.getRange(rowNum, iApplied + 1).setValue(newApplied);

      // Status: terminal only when the entire credit is consumed.
      if (det.fullyConsumed && iStatus >= 0) {
        sheet.getRange(rowNum, iStatus + 1).setValue(PAYABLE_STATUS_APPLIED_TO_BILL);
      }

      // Audit trail in Remarks — mention this bill's portion + remaining credit.
      if (iRemarks >= 0) {
        var paidAmt = iPaid >= 0 ? (parseNumberSafe(data[i][iPaid]) || 0) : 0;
        var leftover = Math.max(Math.round((paidAmt - newApplied) * 100) / 100, 0);
        var note = "Applied to " + billID + " on " + stamp +
                   " — ₱" + det.appliedAmount.toFixed(2) + " this bill" +
                   (det.fullyConsumed ? " (fully consumed)" : ", ₱" + leftover.toFixed(2) + " remaining");
        var existing = String(data[i][iRemarks] || "").trim();
        sheet.getRange(rowNum, iRemarks + 1).setValue(existing ? (existing + " | " + note) : note);
      }
    }
  } catch (ex) {
    Logger.log("markAdvancePaymentsAppliedToBill_ error: " + ex.message);
  }
}

/**
 * Mark a list of prior Billing rows as ROLLED_INTO_BILL after their Balance
 * has been consolidated into a new bill's Arrears column. Mirror of
 * markArrearsPayablesRolledIntoBill_ but for the Billing sheet.
 *
 * Sets PaymentStatus="ROLLED_INTO_BILL", Balance=0, and appends a Remarks
 * note referencing the new BillID. AmountPaid is left alone (no money was
 * received — the obligation was transferred into a new Billing row).
 *
 * Without this, the prior row keeps Balance>0 + PaymentStatus=UNPAID and
 * customer-records.html will keep showing it as outstanding, leading to
 * double-charging if the next month's arrears computation re-includes it.
 */
function markBillingRowsRolledIntoBill_(billIds, newBillID) {
  if (!billIds || billIds.length === 0) return;
  try {
    var sheet = getBillingSheet();
    if (!sheet || sheet.getLastRow() < 2) return;
    var data = sheet.getDataRange().getValues();
    var headers = data[0];

    var iId = -1, iStatus = -1, iBalance = -1, iRemarks = -1, iLastPay = -1;
    for (var j = 0; j < headers.length; j++) {
      var name = String(headers[j] || "").trim();
      if (name === "BillID")              iId = j;
      else if (name === "PaymentStatus")  iStatus = j;
      else if (name === "Balance")        iBalance = j;
      else if (name === "Remarks")        iRemarks = j;
      else if (name === "LastPaymentDate") iLastPay = j;
    }
    if (iId < 0) return;

    var idSet = {};
    for (var k = 0; k < billIds.length; k++) {
      var bid = String(billIds[k] || "").trim();
      if (bid) idSet[bid] = true;
    }
    var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

    for (var i = 1; i < data.length; i++) {
      var bidRow = String(data[i][iId] || "").trim();
      if (!idSet[bidRow]) continue;

      // Idempotent: skip rows already marked rolled.
      if (iStatus >= 0) {
        var curStatus = String(data[i][iStatus] || "").trim().toUpperCase();
        if (curStatus === "ROLLED_INTO_BILL" || curStatus === "PAID") continue;
      }

      var rowNum = i + 1; // 1-based
      if (iStatus  >= 0) sheet.getRange(rowNum, iStatus  + 1).setValue("ROLLED_INTO_BILL");
      if (iBalance >= 0) sheet.getRange(rowNum, iBalance + 1).setValue(0);
      if (iLastPay >= 0 && !String(data[i][iLastPay] || "").trim()) {
        // Only stamp LastPaymentDate if blank — preserve any real prior payment date.
        sheet.getRange(rowNum, iLastPay + 1).setValue(stamp);
      }
      if (iRemarks >= 0) {
        var existing = String(data[i][iRemarks] || "").trim();
        var note = "Rolled into " + newBillID + " on " + stamp;
        sheet.getRange(rowNum, iRemarks + 1).setValue(existing ? (existing + " | " + note) : note);
      }
    }
  } catch (ex) {
    Logger.log("markBillingRowsRolledIntoBill_ error: " + ex.message);
  }
}

function handleAddBill(body) {
  var reqAccountNo = (body.AccountNo || "").toString().trim();
  var reqCustomer  = (body.Customer  || "").toString().trim();
  var reqMeterNo   = (body.MeterNo   || "").toString().trim();
  var reqBillingMo = normalizeBillingMonth(body.BillingMonth);

  if (!reqAccountNo) return jsonResponse({ ok: false, success: false, error: "AccountNo is required" });
  if (!reqCustomer)  return jsonResponse({ ok: false, success: false, error: "Customer is required" });
  if (!reqMeterNo)   return jsonResponse({ ok: false, success: false, error: "MeterNo is required" });
  if (!reqBillingMo) return jsonResponse({ ok: false, success: false, error: "BillingMonth is required in YYYY-MM format" });

  var clientTotalAmountDue = parseNumberSafe(
    body.TotalAmountDue !== undefined ? body.TotalAmountDue : body.TotalAmount
  );

  // ── Server-authoritative Arrears + Installment ────────────────────────────
  // Whatever the client sent is captured for audit but does NOT control the
  // bill. Arrears is derived from open prior bills; Installment is derived
  // from active INSTALLMENT-plan rows in CustomerPayables. This eliminates
  // the dual-source ambiguity created by the Billing→CustomerPayables
  // migration of legacy installments.
  var clientClaimedArrears     = parseNumberSafe(body.Arrears     || 0);
  var clientClaimedInstallment = parseNumberSafe(body.Installment || 0);
  var clientClaimedSurcharges  = parseNumberSafe(body.Surcharges  || 0);
  var clientClaimedAdvances    = parseNumberSafe(body.Advances    || 0);

  var serverArrears = 0;
  var serverInstallment = 0;
  var serverArrearsBreakdown = [];
  var serverSurcharges = 0;
  var serverSurchargeBreakdown = [];
  var serverAdvances = 0;
  var serverAdvancesBreakdown = [];
  var serverAdvancesConsumedDetails = [];
  // Informational-only figures (not charged on this bill): the remaining
  // balance on active installment plans after this month's due, plus any
  // no-plan payables. Persisted below so a later reprint can show the exact
  // "REMAINING OBLIGATIONS" section the customer originally saw — these are
  // NOT recomputed live on reprint because they drift as new payments land.
  var serverFuturePayablesBalance = 0;
  var serverReferencePayables = [];
  try {
    var arrearsResult = computeArrearsForNewBill_(reqAccountNo, reqBillingMo);
    serverArrears = arrearsResult.total;
    serverArrearsBreakdown = arrearsResult.breakdown;
  } catch (e) { Logger.log("server arrears compute failed: " + e.message); }
  try {
    var monthly = computeInstallmentDueThisMonth_(reqAccountNo);
    serverInstallment = monthly && monthly.totalMonthlyDue ? monthly.totalMonthlyDue : 0;
    serverFuturePayablesBalance = monthly && monthly.futureBalance ? monthly.futureBalance : 0;
    serverReferencePayables = (monthly && monthly.referencePayables) ? monthly.referencePayables : [];
  } catch (e) { Logger.log("server installment compute failed: " + e.message); }
  try {
    var surchargeResult = computePastDueSurchargeForNewBill_(reqAccountNo, reqBillingMo);
    serverSurcharges = surchargeResult.total;
    serverSurchargeBreakdown = surchargeResult.breakdown;
  } catch (e) { Logger.log("server surcharge compute failed: " + e.message); }

  if (Math.abs(serverArrears - clientClaimedArrears) > 0.01) {
    Logger.log("Arrears mismatch for " + reqAccountNo + " " + reqBillingMo +
               ": client=" + clientClaimedArrears + " server=" + serverArrears);
  }
  if (Math.abs(serverInstallment - clientClaimedInstallment) > 0.01) {
    Logger.log("Installment mismatch for " + reqAccountNo + " " + reqBillingMo +
               ": client=" + clientClaimedInstallment + " server=" + serverInstallment);
  }
  if (Math.abs(serverSurcharges - clientClaimedSurcharges) > 0.01) {
    Logger.log("Surcharges mismatch for " + reqAccountNo + " " + reqBillingMo +
               ": client=" + clientClaimedSurcharges + " server=" + serverSurcharges);
  }

  // Server-authoritative TotalAmountDue:
  //   CurrentAmount + Arrears + Surcharges + Installment - Discounts - Advances
  // Falls back to the client-supplied number only if every component is
  // missing (shouldn't happen, but defensive).
  var currentAmt = parseNumberSafe(body.CurrentAmount);
  var discounts  = parseNumberSafe(body.Discounts  || 0);

  // ── Admin promo lookup ──────────────────────────────────────────
  // Apply any Active promo for this BillingMonth, but only to customers
  // whose AccountCategory matches the promo's EligibleStatus (default:
  // "Active"). The discount is added to the bill's Discounts column, so
  // the standard TotalAmountDue formula picks it up automatically.
  //
  // Promo discount only touches the CURRENT MONTH'S water charge:
  //   waterSubtotal = CurrentAmount
  // Arrears and Surcharges (past-due penalties) stay full-price, and
  // Installment / amortization (Installation Fee, Pipe Hose, etc.) are
  // separate payment plans that stay full-price too. PromoApplied JSON
  // gets stamped on the row below so we can audit + skip on backfill.
  var promoApplied = null;
  var promoDiscountAmt = 0;
  try {
    var activePromo = getActivePromoForMonth_(reqBillingMo);
    if (activePromo) {
      var customerStatus = lookupCustomerStatus_(reqAccountNo);
      var requiredStatus = String(activePromo.EligibleStatus || "Active").trim();
      var eligible = !requiredStatus ||
                     (customerStatus && customerStatus.toLowerCase() === requiredStatus.toLowerCase());
      if (eligible) {
        var waterSubtotal = Math.max(Math.round(currentAmt * 100) / 100, 0);
        promoDiscountAmt = computePromoDiscountForBill_(activePromo, waterSubtotal, discounts);
        if (promoDiscountAmt > 0) {
          discounts = Math.round((discounts + promoDiscountAmt) * 100) / 100;
          promoApplied = {
            promoId:          activePromo.PromoID,
            name:             activePromo.Name,
            type:             activePromo.Type,
            amount:           activePromo.Amount,
            cap:              activePromo.Cap,
            waterSubtotal:    waterSubtotal,
            computedDiscount: promoDiscountAmt,
            appliedAt:        Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss"),
            source:           "generation"
          };
        }
      }
    }
  } catch (pEx) { Logger.log("promo lookup failed (non-fatal): " + pEx.message); }

  // Advances come from open ADVANCE_PAYMENT credits in CustomerPayables, NOT
  // from the client payload. We cap consumption at the gross water bill total
  // (everything except Advances itself, floored at 0) so the bill can never
  // go negative — any unused credit stays unredeemed for next month.
  var billGrossPreAdvance = Math.max(
    Math.round((currentAmt + serverArrears + serverSurcharges + serverInstallment - discounts) * 100) / 100,
    0
  );
  try {
    var advancesResult = computeAdvancesForNewBill_(reqAccountNo, billGrossPreAdvance);
    serverAdvances                = advancesResult.total;
    serverAdvancesBreakdown       = advancesResult.breakdown;
    serverAdvancesConsumedDetails = advancesResult.consumedDetails;
  } catch (e) { Logger.log("server advances compute failed: " + e.message); }

  if (Math.abs(serverAdvances - clientClaimedAdvances) > 0.01) {
    Logger.log("Advances mismatch for " + reqAccountNo + " " + reqBillingMo +
               ": client=" + clientClaimedAdvances + " server=" + serverAdvances);
  }

  var computedTotal = Math.max(
    Math.round((billGrossPreAdvance - serverAdvances) * 100) / 100,
    0
  );
  var totalAmountDue = computedTotal > 0 ? computedTotal : clientTotalAmountDue;

  var billingDeviceID   = (body.DeviceID || body.deviceId || body.deviceID || "").toString().trim();
  var incomingReadingID = (body.ReadingID || body.readingId || body.ReadingId || "").toString().trim();
  if (!incomingReadingID && billingDeviceID) {
    return jsonResponse({ ok: false, success: false, error: "ReadingID is required to create a bill" });
  }

  var sheet = getBillingSheet();
  ensureBillingHeaders_();
  var hMap  = getHeaderMap(sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]);

  if (incomingReadingID) {
    var dupByRid = findExistingBillByReadingID(sheet, incomingReadingID);
    if (dupByRid) {
      return jsonResponse({
        ok: false, success: false, duplicate: true,
        error: "Bill already exists for this account and billing month",
        AccountNo: reqAccountNo, BillingMonth: reqBillingMo,
        ExistingBillID: dupByRid.BillID, ExistingRow: dupByRid.row
      });
    }
  }
  var dupByAcct = findExistingBillByAccountAndMonth(sheet, reqAccountNo, reqBillingMo);
  if (dupByAcct) {
    return jsonResponse({
      ok: false, success: false, duplicate: true,
      error: "Bill already exists for this account and billing month",
      AccountNo: reqAccountNo, BillingMonth: reqBillingMo,
      ExistingBillID: dupByAcct.BillID, ExistingRow: dupByAcct.row
    });
  }

  var now       = new Date();
  var timestamp = body.Timestamp ||
                  Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
  var billID    = generateBillID(now);

  var serverPrevRdg     = parseNumberSafe(body.PrevRdg);
  var serverPresRdg     = parseNumberSafe(body.PresRdg);
  var serverConsumption = parseFloat((serverPresRdg - serverPrevRdg).toFixed(4));

  var colCount = Object.keys(hMap).length;
  var newRow   = new Array(colCount).fill("");

  function set(col, val) {
    if (hMap[col] !== undefined) newRow[hMap[col]] = (val !== undefined && val !== null) ? val : "";
  }

  set("BillID",          billID);
  set("Timestamp",       timestamp);
  set("BillingMonth",    reqBillingMo);
  set("AccountNo",       reqAccountNo);
  set("Customer",        reqCustomer);
  set("Address",         (body.Address || "").toString().trim());
  set("MeterNo",         reqMeterNo);
  set("Type",            (body.Type    || "").toString().trim());
  set("PrevRdg",         serverPrevRdg);
  set("PresRdg",         serverPresRdg);
  set("Consumption",     serverConsumption);
  set("CurrentAmount",   currentAmt);
  // Arrears + Installment are now server-authoritative. The client values
  // are preserved in audit columns for divergence monitoring.
  set("Arrears",                  serverArrears);
  set("Surcharges",               serverSurcharges);
  set("SurchargeWaived",          (body.SurchargeWaived || "NO").toString().trim());
  set("Installment",              serverInstallment);
  set("Advances",                 serverAdvances);
  set("Discounts",                discounts);
  set("TotalAmountDue",           totalAmountDue);
  set("PaymentStatus",            "UNPAID");
  set("AmountPaid",               0);
  set("Balance",                  totalAmountDue);
  set("ClientClaimedArrears",     clientClaimedArrears);
  set("ClientClaimedInstallment", clientClaimedInstallment);
  set("ClientClaimedSurcharges",  clientClaimedSurcharges);
  set("ClientClaimedAdvances",    clientClaimedAdvances);
  set("ServerComputedArrears",    serverArrears);
  set("ServerComputedInstallment", serverInstallment);
  set("ServerComputedSurcharges",  serverSurcharges);
  // Promo audit columns — empty strings if no promo applied.
  set("PromoDiscount",            promoDiscountAmt || 0);
  set("PromoApplied",             promoApplied ? JSON.stringify(promoApplied) : "");
  set("ServerComputedAdvances",    serverAdvances);
  set("PeriodFrom",     (body.PeriodFrom     || "").toString().trim());
  set("PeriodTo",       (body.PeriodTo       || "").toString().trim());
  set("DueDate",        (body.DueDate        || "").toString().trim());
  set("DisconnectDate", (body.DisconnectDate || "").toString().trim());

  var generatedBy = (body.GeneratedBy || body.ReaderID || body.MeterReader ||
                     body.Reader || body.readerId || body.generatedBy || "").toString().trim();
  set("GeneratedBy", generatedBy);
  set("Reader",      generatedBy);
  set("ReaderID",    generatedBy);
  set("DeviceID",    billingDeviceID);
  set("ReadingID",   incomingReadingID);

  // Persist the per-payable breakdown of this month's Installment so the
  // payment-split logic can decrement matching CustomerPayables rows.
  // Accepts either a JSON string or an already-parsed array.
  var rawBreakdown = body.InstallmentBreakdown || body.installmentBreakdown || "";
  var breakdownJson = "";
  if (rawBreakdown) {
    if (typeof rawBreakdown === "string") {
      breakdownJson = rawBreakdown.trim();
    } else {
      try { breakdownJson = JSON.stringify(rawBreakdown); }
      catch (e) { breakdownJson = ""; }
    }
  }
  set("InstallmentBreakdown", breakdownJson);

  // Persist the server's authoritative arrears breakdown so reprints later
  // can show the exact same per-source rows that were printed at save time.
  var arrearsBreakdownJson = "";
  try { arrearsBreakdownJson = JSON.stringify(serverArrearsBreakdown || []); }
  catch (e) { arrearsBreakdownJson = "[]"; }
  set("ArrearsBreakdown", arrearsBreakdownJson);

  // Same for the surcharge breakdown — penalty per past-due source rolled in.
  var surchargeBreakdownJson = "";
  try { surchargeBreakdownJson = JSON.stringify(serverSurchargeBreakdown || []); }
  catch (e) { surchargeBreakdownJson = "[]"; }
  set("SurchargeBreakdown", surchargeBreakdownJson);

  // And the advances breakdown — credits consumed this bill, per source.
  var advancesBreakdownJson = "";
  try { advancesBreakdownJson = JSON.stringify(serverAdvancesBreakdown || []); }
  catch (e) { advancesBreakdownJson = "[]"; }
  set("AdvancesBreakdown", advancesBreakdownJson);

  // Informational "REMAINING OBLIGATIONS" figures — see comment above where
  // these are computed. Persisted verbatim so reprint matches the original.
  var referencePayablesJson = "";
  try { referencePayablesJson = JSON.stringify(serverReferencePayables || []); }
  catch (e) { referencePayablesJson = "[]"; }
  set("ReferencePayables",     referencePayablesJson);
  set("FuturePayablesBalance", serverFuturePayablesBalance);

  sheet.appendRow(newRow);

  // Mark any ARREARS-type CustomerPayables AND prior Billing rows we just
  // rolled into this bill as ROLLED_INTO_BILL so they don't get counted
  // again next month. Safe even if either list is empty. Failures are
  // logged but do not roll back the bill.
  try {
    var rolledPayableIds = [];
    var rolledBillIds    = [];
    for (var rb = 0; rb < (serverArrearsBreakdown || []).length; rb++) {
      var brItem = serverArrearsBreakdown[rb];
      if (!brItem) continue;
      if (brItem.source === "ARREARS_PAYABLE" && brItem.payableId) {
        rolledPayableIds.push(brItem.payableId);
      } else if (brItem.source === "BILLING_ROW" && brItem.billId) {
        rolledBillIds.push(brItem.billId);
      }
    }
    if (rolledPayableIds.length > 0) {
      markArrearsPayablesRolledIntoBill_(rolledPayableIds, billID);
    }
    if (rolledBillIds.length > 0) {
      markBillingRowsRolledIntoBill_(rolledBillIds, billID);
    }
  } catch (e) {
    Logger.log("rolled-into-bill marking failed: " + e.message);
  }

  // Stamp the per-row consumption tally on each consumed ADVANCE_PAYMENT.
  // Status only flips to APPLIED_TO_BILL when a row is fully consumed; partial
  // consumption keeps Status=PAID and the leftover surfaces on the next bill.
  try {
    if (serverAdvancesConsumedDetails && serverAdvancesConsumedDetails.length > 0) {
      markAdvancePaymentsAppliedToBill_(serverAdvancesConsumedDetails, billID);
    }
  } catch (e) {
    Logger.log("applied-to-bill marking failed: " + e.message);
  }

  return jsonResponse({
    ok:          true,
    success:     true,
    message:     "Bill saved",
    BillID:      billID,
    ReadingID:   incomingReadingID,
    AccountNo:   reqAccountNo,
    BillingMonth: reqBillingMo,
    row:         sheet.getLastRow(),
    bill: {
      BillID:                  billID,
      BillingMonth:            reqBillingMo,
      AccountNo:               reqAccountNo,
      Customer:                reqCustomer,
      Address:                 (body.Address  || "").toString().trim(),
      MeterNo:                 reqMeterNo,
      PrevRdg:                 serverPrevRdg,
      PresRdg:                 serverPresRdg,
      Consumption:             serverConsumption,
      CurrentAmount:           currentAmt,
      Arrears:                 serverArrears,
      Surcharges:              serverSurcharges,
      SurchargeWaived:         (body.SurchargeWaived || "NO").toString().trim(),
      Installment:             serverInstallment,
      Advances:                serverAdvances,
      Discounts:               discounts,
      TotalAmountDue:          totalAmountDue,
      PaymentStatus:           "UNPAID",
      AmountPaid:              0,
      Balance:                 totalAmountDue,
      DueDate:                 (body.DueDate || "").toString().trim(),
      ReadingID:               incomingReadingID,
      Timestamp:               timestamp,
      ClientClaimedArrears:    clientClaimedArrears,
      ClientClaimedInstallment: clientClaimedInstallment,
      ClientClaimedSurcharges: clientClaimedSurcharges,
      ClientClaimedAdvances:   clientClaimedAdvances,
      ArrearsBreakdown:        serverArrearsBreakdown,
      SurchargeBreakdown:      serverSurchargeBreakdown,
      AdvancesBreakdown:       serverAdvancesBreakdown,
      // Admin-promo audit. PromoDiscount is the peso amount the server
      // ADDED to Discounts; PromoApplied is the snapshot JSON
      // ({promoId, name, type, amount, cap, computedDiscount, …}) used by
      // the mobile SOA to render the itemized "Discounts" line. Empty
      // string when no promo was applied (keeps the response shape
      // consistent for clients that always read these fields).
      PromoDiscount:           promoDiscountAmt || 0,
      PromoApplied:            promoApplied ? JSON.stringify(promoApplied) : ""
    }
  });
}

// ============================================================
// BILLING — handleFixDoubleChargedBills (one-time data-fix endpoint)
// ------------------------------------------------------------
// Older app versions wrote the CustomerPayables balance into each new bill's
// "Installment" column, which inflated TotalAmountDue / Balance and caused
// the web portal to charge the customer twice. This endpoint detects affected
// rows and corrects the Installment column to "this month's amortization"
// (sum of MonthlyDue across active INSTALLMENT plans). For payables without
// a payment plan, the corrected Installment is 0.
//
// Params (GET or POST):
//   accountNo (optional): limit fix to one account
//   dryRun    (optional): "true"/"false" — preview only. Defaults to TRUE
//                          for GET so accidental URL hits never mutate data.
//
// Detection criteria (intentionally conservative):
//   - PaymentStatus is UNPAID/PARTIAL/blank
//   - AmountPaid is 0 (never touches a bill someone has paid against)
//   - Installment > 0
//   - The current unpaid CustomerPayables balance for this account is > 0
//     AND matches the bill's Installment within ₱0.01 tolerance
// ============================================================

function handleFixDoubleChargedBills(params) {
  var p = params || {};
  var acctFilter = (p.accountNo || p.AccountNo || "").toString().trim().toLowerCase();
  var dryRunRaw = (p.dryRun !== undefined ? p.dryRun : "true").toString().trim().toLowerCase();
  var dryRun = !(dryRunRaw === "false" || dryRunRaw === "0" || dryRunRaw === "no");

  try {
    var sheet = getBillingSheet();
    if (!sheet || sheet.getLastRow() < 2) {
      return jsonResponse({ ok: true, dryRun: dryRun, scanned: 0, fixed: 0, candidates: [] });
    }

    ensureBillingHeaders_();
    var data = sheet.getDataRange().getValues();
    var headers = data[0];
    var h = getHeaderMap(headers);

    var iBillID         = h["BillID"]               !== undefined ? h["BillID"]               : -1;
    var iAcct           = h["AccountNo"]            !== undefined ? h["AccountNo"]            : -1;
    var iMonth          = h["BillingMonth"]         !== undefined ? h["BillingMonth"]         : -1;
    var iInstallment    = h["Installment"]          !== undefined ? h["Installment"]          : -1;
    var iTotalAmountDue = h["TotalAmountDue"]       !== undefined ? h["TotalAmountDue"]       : -1;
    var iBalance        = h["Balance"]              !== undefined ? h["Balance"]              : -1;
    var iAmountPaid     = h["AmountPaid"]           !== undefined ? h["AmountPaid"]           : -1;
    var iPayStatus      = h["PaymentStatus"]        !== undefined ? h["PaymentStatus"]        : -1;
    var iBreakdown      = h["InstallmentBreakdown"] !== undefined ? h["InstallmentBreakdown"] : -1;

    if (iAcct === -1 || iInstallment === -1 || iTotalAmountDue === -1) {
      return jsonResponse({
        ok: false,
        error: "Billing sheet missing required columns (AccountNo, Installment, TotalAmountDue)"
      });
    }

    // Lazy-cached per-account snapshot.
    var monthlyCache = {};
    var balanceCache = {};
    function snapshotFor(accountNo) {
      var key = String(accountNo || "").trim().toLowerCase();
      if (!key) return { monthly: { totalMonthlyDue: 0, breakdown: [] }, balance: 0 };
      if (!monthlyCache.hasOwnProperty(key)) {
        monthlyCache[key] = computeInstallmentDueThisMonth_(accountNo);
        balanceCache[key] = getPendingCustomerPayablesSummary_(accountNo).totalBalance || 0;
      }
      return { monthly: monthlyCache[key], balance: balanceCache[key] };
    }

    var candidates = [];
    var fixedCount = 0;
    var scanned = 0;

    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var acct = (iAcct >= 0 ? row[iAcct] : "").toString().trim();
      if (!acct) continue;
      if (acctFilter && acct.toLowerCase() !== acctFilter) continue;
      scanned++;

      var amountPaid = iAmountPaid >= 0 ? parseNumberSafe(row[iAmountPaid]) : 0;
      if (amountPaid > 0.009) continue;

      var status = iPayStatus >= 0 ? row[iPayStatus].toString().trim().toUpperCase() : "UNPAID";
      if (status !== "UNPAID" && status !== "PARTIAL" && status !== "") continue;

      var installment = parseNumberSafe(row[iInstallment]);
      if (!(installment > 0.009)) continue;

      var snap = snapshotFor(acct);
      var payablesBal = snap.balance;
      if (!(payablesBal > 0.009)) continue;

      // Exact-match heuristic — only fix bills whose Installment column exactly
      // equals the (current) unpaid customer-payables balance.
      if (Math.abs(installment - payablesBal) > 0.01) continue;

      // The CORRECT Installment for this bill is just this month's amortization
      // (the sum of MonthlyDue across active INSTALLMENT plans). If the user
      // hasn't set up INSTALLMENT plans yet, this is 0 — and the customer
      // payables remain as "reference-only" obligations on the SOA.
      var correctInstallment = snap.monthly.totalMonthlyDue || 0;
      var delta = Math.round((installment - correctInstallment) * 100) / 100;
      if (delta <= 0.009) continue; // already correct or rounding noise

      var oldTotalAmountDue = parseNumberSafe(row[iTotalAmountDue]);
      var oldBalance = iBalance >= 0 ? parseNumberSafe(row[iBalance]) : oldTotalAmountDue;

      var newInstallment    = Math.max(Math.round(correctInstallment * 100) / 100, 0);
      var newTotalAmountDue = Math.max(Math.round((oldTotalAmountDue - delta) * 100) / 100, 0);
      var newBalance        = Math.max(Math.round((oldBalance        - delta) * 100) / 100, 0);
      var breakdownJson     = snap.monthly.breakdown && snap.monthly.breakdown.length
                                ? JSON.stringify(snap.monthly.breakdown) : "";

      var candidate = {
        row: i + 1,
        BillID: iBillID >= 0 ? row[iBillID].toString().trim() : "",
        AccountNo: acct,
        BillingMonth: iMonth >= 0 ? row[iMonth].toString().trim() : "",
        PaymentStatus: status || "UNPAID",
        currentPayablesBalance: Math.round(payablesBal * 100) / 100,
        correctMonthlyDue: Math.round(correctInstallment * 100) / 100,
        oldInstallment: Math.round(installment * 100) / 100,
        newInstallment: newInstallment,
        oldTotalAmountDue: Math.round(oldTotalAmountDue * 100) / 100,
        newTotalAmountDue: newTotalAmountDue,
        oldBalance: Math.round(oldBalance * 100) / 100,
        newBalance: newBalance,
        breakdownAttached: breakdownJson.length > 0
      };

      if (!dryRun) {
        sheet.getRange(i + 1, iInstallment    + 1).setValue(newInstallment);
        sheet.getRange(i + 1, iTotalAmountDue + 1).setValue(newTotalAmountDue);
        if (iBalance   >= 0) sheet.getRange(i + 1, iBalance   + 1).setValue(newBalance);
        if (iBreakdown >= 0) sheet.getRange(i + 1, iBreakdown + 1).setValue(breakdownJson);
        fixedCount++;
      }

      candidates.push(candidate);
    }

    return jsonResponse({
      ok: true,
      dryRun: dryRun,
      accountFilter: acctFilter || null,
      scanned: scanned,
      matched: candidates.length,
      fixed: fixedCount,
      candidates: candidates,
      note: dryRun
        ? "Dry run — no rows were modified. Call with dryRun=false to apply."
        : "Rows updated. Installment = this-month amortization; TotalAmountDue & Balance recomputed."
    });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "fixDoubleChargedBills: " + ex.message });
  }
}

// ============================================================
// BILLING — handleSetInstallmentPlan
// Convert (or update) an existing CustomerPayables row to an INSTALLMENT
// plan with a defined TermMonths so it starts amortizing each month onto
// the customer's bill.
//
// POST body (or GET params):
//   PayableID    — required
//   TermMonths   — required, integer >= 1
//   MonthlyDue   — optional; default = round(Balance / TermMonths, 2)
// ============================================================
function handleSetInstallmentPlan(body) {
  var p = body || {};
  var payableId  = String(p.PayableID || p.payableId || "").trim();
  var termMonths = parseInt(p.TermMonths || p.termMonths, 10);
  var explicitMonthly = parseNumberSafe(p.MonthlyDue !== undefined ? p.MonthlyDue : p.monthlyDue);

  if (!payableId)           return jsonResponse({ ok: false, error: "PayableID is required" });
  if ([3, 6, 12].indexOf(Number(termMonths)) === -1) {
    return jsonResponse({ ok: false, error: "TermMonths must be 3, 6, or 12" });
  }

  try {
    var sheet = getCustomerPayablesSheet_();
    if (!sheet) return jsonResponse({ ok: false, error: "CustomerPayables sheet not found" });
    ensureCustomerPayablesHeaders_();

    var data = sheet.getDataRange().getValues();
    var h = data[0].map(function(x){ return String(x || "").trim(); });
    var iPid    = findHeaderIndex(h, ["PayableID"]);
    var iPlan   = findHeaderIndex(h, ["PaymentPlan"]);
    var iTerm   = findHeaderIndex(h, ["TermMonths"]);
    var iMonth  = findHeaderIndex(h, ["MonthlyDue"]);
    var iNet    = findHeaderIndex(h, ["NetAmount"]);
    var iPaid   = findHeaderIndex(h, ["AmountPaid"]);
    var iBal    = findHeaderIndex(h, ["Balance"]);
    var iStatus = findHeaderIndex(h, ["Status"]);

    if (iPid === -1) return jsonResponse({ ok: false, error: "PayableID column missing" });

    for (var r = 1; r < data.length; r++) {
      if (String(data[r][iPid] || "").trim() !== payableId) continue;
      var status = iStatus >= 0 ? String(data[r][iStatus] || "").trim().toUpperCase() : "";
      if (status === "PAID" || status === "CANCELLED" || status === "VOID") {
        return jsonResponse({ ok: false, error: "Payable is " + status + "; cannot start an installment plan." });
      }
      var net  = iNet  >= 0 ? (parseNumberSafe(data[r][iNet])  || 0) : 0;
      var paid = iPaid >= 0 ? (parseNumberSafe(data[r][iPaid]) || 0) : 0;
      var bal  = iBal  >= 0 ? parseNumberSafe(data[r][iBal])         : null;
      if (bal === null || isNaN(bal) || bal < 0) bal = Math.max(net - paid, 0);
      if (bal <= 0.009) return jsonResponse({ ok: false, error: "Payable has zero balance; nothing to amortize." });

      var monthlyDue = (explicitMonthly !== null && explicitMonthly > 0)
        ? Math.round(explicitMonthly * 100) / 100
        : Math.round((bal / termMonths) * 100) / 100;

      if (iPlan  >= 0) sheet.getRange(r + 1, iPlan  + 1).setValue("INSTALLMENT");
      if (iTerm  >= 0) sheet.getRange(r + 1, iTerm  + 1).setValue(termMonths);
      if (iMonth >= 0) sheet.getRange(r + 1, iMonth + 1).setValue(monthlyDue);

      return jsonResponse({
        ok: true, success: true,
        PayableID: payableId,
        TermMonths: termMonths,
        MonthlyDue: monthlyDue,
        balance: Math.round(bal * 100) / 100,
        message: "Installment plan set. Customer will be billed " + monthlyDue.toFixed(2)
               + "/month for up to " + termMonths + " months."
      });
    }

    return jsonResponse({ ok: false, error: "PayableID not found: " + payableId });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "setInstallmentPlan: " + ex.message });
  }
}

// ============================================================
// BILLING — handleGetBilling, handleGetBillingForAccount
// ============================================================

function handleGetBilling(params) {
  var billID = (params.BillID || "").toString().trim();
  if (!billID) return jsonResponse({ ok: false, error: "BillID required" });

  var sheet = getBillingSheet();
  var headers = readHeaders_(sheet);
  var h = getHeaderMap(headers);
  var iBillID = h["BillID"] !== undefined ? h["BillID"] : -1;

  // Original compared with .toString().trim() (case-sensitive).
  var rowNum = findRowByColumnEq_(sheet, iBillID, billID, { caseSensitive: true });
  if (rowNum < 0) return jsonResponse({ ok: false, success: false, error: "Bill not found: " + billID });

  var row = sheet.getRange(rowNum, 1, 1, headers.length).getValues()[0];
  return jsonResponse({ ok: true, success: true, data: rowToObject(headers, row) });
}

function handleGetBillingForAccount(params) {
  var accountNo = (params.AccountNo || "").toString().trim();
  if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo required" });

  var sheet = getBillingSheet();
  var headers = readHeaders_(sheet);
  var h = getHeaderMap(headers);
  var iAcc = h["AccountNo"] !== undefined ? h["AccountNo"] : -1;

  var matchedRows = findAllRowsByColumnEq_(sheet, iAcc, accountNo);
  if (!matchedRows.length) return jsonResponse({ ok: true, success: true, data: [] });

  // Batch-read the contiguous span containing all matches, then index in.
  // Cheaper than N single-row reads when there are several bills per account.
  var minR = matchedRows[0];
  var maxR = matchedRows[matchedRows.length - 1];
  var block = sheet.getRange(minR, 1, maxR - minR + 1, headers.length).getValues();
  var rows = [];
  for (var i = 0; i < matchedRows.length; i++) {
    rows.push(rowToObject(headers, block[matchedRows[i] - minR]));
  }
  return jsonResponse({ ok: true, success: true, data: rows });
}

// ============================================================
// BILLING — handleSearchBilling (IMPROVED)
// Searches BillID, AccountNo, Customer, MeterNo, BillingMonth.
// Returns full Billing rows as objects using actual sheet headers.
// Sorts UNPAID/PARTIAL rows first, PAID last.
// ============================================================

function handleSearchBilling(params) {
  var query       = (params.query || params.AccountNo || params.MeterNo || params.BillID || "")
                    .toString().trim().toLowerCase();
  var billIdQuery = (params.BillID || params.billId || "").toString().trim();

  try {
    var sheet = getBillingSheet();
    var data  = sheet.getDataRange().getValues();
    if (!data || data.length <= 1) return jsonResponse({ ok: true, rows: [], count: 0 });

    var headers = data[0].map(function(h) { return String(h || "").trim(); });

    var billIdIdx       = findHeaderIndex(headers, ["BillID", "Bill ID"]);
    var acctIdx         = findHeaderIndex(headers, ["AccountNo", "Account No", "Account"]);
    var custIdx         = findHeaderIndex(headers, ["Customer", "Customer Name", "Name"]);
    var meterIdx        = findHeaderIndex(headers, ["MeterNo", "Meter No", "Meter"]);
    var billingMonthIdx = findHeaderIndex(headers, ["BillingMonth", "Billing Month"]);

    var result = [];

    for (var i = 1; i < data.length; i++) {
      var r = data[i];

      // Skip blank rows
      var hasValue = false;
      for (var c = 0; c < r.length; c++) {
        if (String(r[c] || "").trim()) { hasValue = true; break; }
      }
      if (!hasValue) continue;

      var rowBillId = billIdIdx       >= 0 ? String(r[billIdIdx]       || "").trim() : "";
      var rowAcct   = acctIdx         >= 0 ? String(r[acctIdx]         || "").trim() : "";
      var rowCust   = custIdx         >= 0 ? String(r[custIdx]         || "").trim() : "";
      var rowMeter  = meterIdx        >= 0 ? String(r[meterIdx]        || "").trim() : "";
      var rowBm     = billingMonthIdx >= 0 ? String(r[billingMonthIdx] || "").trim() : "";

      var matches = false;

      if (billIdQuery && rowBillId && toCanonical(rowBillId) === toCanonical(billIdQuery)) {
        matches = true;
      }

      if (!matches && query) {
        if ((rowBillId && rowBillId.toLowerCase().indexOf(query) >= 0) ||
            (rowAcct   && rowAcct.toLowerCase().indexOf(query)   >= 0) ||
            (rowCust   && rowCust.toLowerCase().indexOf(query)   >= 0) ||
            (rowMeter  && rowMeter.toLowerCase().indexOf(query)  >= 0) ||
            (rowBm     && rowBm.toLowerCase().indexOf(query)     >= 0)) {
          matches = true;
        }
      }

      if (!query && !billIdQuery) matches = true;

      if (!matches) continue;

      var rowObj = {};
      headers.forEach(function(h, idx) {
        var v = r[idx];
        if (v instanceof Date) {
          try {
            rowObj[h] = Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
          } catch (ex) {
            rowObj[h] = v.toString();
          }
        } else {
          rowObj[h] = (v !== null && v !== undefined) ? String(v) : "";
        }
      });
      result.push(rowObj);
    }

    // Sort: UNPAID/PARTIAL first, PAID last
    result.sort(function(a, b) {
      var sA = String(a["PaymentStatus"] || "").toUpperCase();
      var sB = String(b["PaymentStatus"] || "").toUpperCase();
      var oA = sA === "PAID" ? 1 : 0;
      var oB = sB === "PAID" ? 1 : 0;
      return oA - oB;
    });

    return jsonResponse({ ok: true, rows: result, count: result.length });

  } catch (ex) {
    return jsonResponse({ ok: false, error: ex.toString() });
  }
}

// ============================================================
// BILLING — handleGetBillingById (NEW)
// GET ?op=getbillingbyid&BillID=BILL-...
// Returns a single Billing row by BillID. All fields included.
// ============================================================

function handleGetBillingById(params) {
  var billId = (params.BillID || params.billId || params.billid || "").toString().trim();
  if (!billId) return jsonResponse({ ok: false, error: "BillID is required" });

  try {
    var sheet = getBillingSheet();
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return jsonResponse({ ok: false, error: "Bill not found" });

    var headers = readHeaders_(sheet).map(function(h) { return String(h || "").trim(); });
    var billIdIdx = findHeaderIndex(headers, ["BillID", "Bill ID"]);
    if (billIdIdx < 0) return jsonResponse({ ok: false, error: "BillID column not found in Billing sheet" });

    // Scan the BillID column only, comparing via toCanonical
    // (case- and punctuation-insensitive).
    var billCol = sheet.getRange(2, billIdIdx + 1, lastRow - 1, 1).getValues();
    var needle = toCanonical(billId);
    var foundRow = -1;
    for (var i = 0; i < billCol.length; i++) {
      if (toCanonical(String(billCol[i][0] || "").trim()) === needle) {
        foundRow = i + 2;
        break;
      }
    }
    if (foundRow < 0) return jsonResponse({ ok: false, error: "Bill not found: " + billId });

    var rowData = sheet.getRange(foundRow, 1, 1, headers.length).getValues()[0];
    var rowObj = { ok: true };
    headers.forEach(function(h, idx) {
      var v = rowData[idx];
      if (v instanceof Date) {
        try {
          rowObj[h] = Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd");
        } catch (ex) {
          rowObj[h] = v.toString();
        }
      } else {
        rowObj[h] = (v !== null && v !== undefined) ? String(v) : "";
      }
    });
    return jsonResponse(rowObj);

  } catch (ex) {
    return jsonResponse({ ok: false, error: ex.toString() });
  }
}

// ============================================================
// BILLING — handleMarkBillingStatus / handleMarkBillingStatusInternal
// ============================================================

function handleMarkBillingStatus(body) {
  return handleMarkBillingStatusInternal(body);
}

function handleMarkBillingStatusInternal(body) {
  var billID     = (body.BillID      || "").toString().trim();
  var accountNo  = (body.AccountNo   || "").toString().trim();
  var status     = (body.PaymentStatus || body.status || "PAID").toString().trim().toUpperCase();
  var amountPaid = parseNumberSafe(body.AmountPaid || body.amount || 0);
  var cashierID  = (body.CashierID   || body.cashierID   || "").toString().trim();
  var payDate    = (body.PaymentDate  ||
                   Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd")).toString().trim();
  var saleID     = (body.SaleID || body.LastSaleID || "").toString().trim();

  var sheet = getBillingSheet();
  var data  = sheet.getDataRange().getValues();
  var h     = getHeaderMap(data[0]);

  var iBillID    = h["BillID"]        !== undefined ? h["BillID"]        : -1;
  var iAccountNo = h["AccountNo"]     !== undefined ? h["AccountNo"]     : -1;
  var iStatus    = h["PaymentStatus"] !== undefined ? h["PaymentStatus"] : -1;
  var iPaid      = h["AmountPaid"]    !== undefined ? h["AmountPaid"]    : -1;
  var iBalance   = h["Balance"]       !== undefined ? h["Balance"]       : -1;
  var iTotalDue  = h["TotalAmountDue"]!== undefined ? h["TotalAmountDue"]: -1;
  var iCashier   = h["CashierID"]     !== undefined ? h["CashierID"]     : -1;
  var iPayDate   = h["PaymentDate"]   !== undefined ? h["PaymentDate"]   : -1;
  var iLastSale  = h["LastSaleID"]    !== undefined ? h["LastSaleID"]    : -1;

  for (var i = 1; i < data.length; i++) {
    var row       = data[i];
    var matchBill = billID    && iBillID    >= 0 && row[iBillID].toString().trim()    === billID;
    var matchAcc  = accountNo && iAccountNo >= 0 && row[iAccountNo].toString().trim() === accountNo;
    if (!matchBill && !matchAcc) continue;

    var sheetRow = i + 1;

    if (iStatus  >= 0) sheet.getRange(sheetRow, iStatus  + 1).setValue(status);
    if (iPaid    >= 0) sheet.getRange(sheetRow, iPaid    + 1).setValue(amountPaid);
    if (iCashier >= 0) sheet.getRange(sheetRow, iCashier + 1).setValue(cashierID);
    if (iPayDate >= 0) sheet.getRange(sheetRow, iPayDate + 1).setValue(payDate);
    if (iLastSale>= 0) sheet.getRange(sheetRow, iLastSale + 1).setValue(saleID);

    if (iBalance >= 0 && iTotalDue >= 0) {
      var totalDue = parseNumberSafe(row[iTotalDue]);
      var balance  = Math.max(0, totalDue - amountPaid);
      sheet.getRange(sheetRow, iBalance + 1).setValue(balance);
    }

    return jsonResponse({ ok: true, success: true, message: "Billing status updated", row: sheetRow });
  }

  return jsonResponse({
    ok: false, success: false,
    error: "Bill not found — BillID=" + billID + " / AccountNo=" + accountNo
  });
}

// ============================================================
// WEB CASHIERING — handleSaveWebSale (IMPROVED)
//
// Atomically:
//   1. Validates: BillID, AccountNo, AmountPaid, PaymentMethod, CashierID
//   2. Finds Billing row by BillID (fallback: AccountNo + BillingMonth)
//   3. Rejects if already PAID with balance <= 0
//   4. Calculates partial/exact/overpayment amounts
//   5. Generates SaleID, ReceiptNo, PaymentDate
//   6. Appends one Sales row (header-based column mapping)
//   7. Updates Billing row: AmountPaid, Balance, PaymentStatus, LastSaleID
//   8. Returns full success response with all relevant IDs and amounts
//
// Payment logic:
//   cashReceived < balance  → PARTIAL  (changeAmount = 0)
//   cashReceived = balance  → PAID     (changeAmount = 0)
//   cashReceived > balance  → PAID     (changeAmount = excess, only balance applied)
//
// Sales schema columns (WEB_SALES_HEADERS):
//   SaleID, ReceiptNo, BillID, BillingMonth, AccountNo, Customer, Address, MeterNo,
//   AmountPaid, ArrearsCovered, SurchargesCovered, InstallmentAmount, Advances,
//   ChangeAmount, PaymentMethod, CashierID, DeviceID, PaymentDate, Remarks
// ============================================================

function handleSaveWebSale(e, fallbackBody) {
  // fallbackBody is already the fully parsed body from doPost → parseRequestBody
  var data = fallbackBody || {};

  try {
    // 1. Extract and validate fields
    var billId        = String(data.BillID        || data.billId        || "").trim();
    var accountNo     = String(data.AccountNo     || data.accountNo     || "").trim();
    var customer      = String(data.Customer      || data.customer      || "").trim();
    var address       = String(data.Address       || data.address       || "").trim();
    var meterNo       = String(data.MeterNo       || data.meterNo       || "").trim();
    var billingMonth  = String(data.BillingMonth  || data.billingMonth  || "").trim();
    var paymentMethod = String(data.PaymentMethod || data.paymentMethod || "").trim().toUpperCase();
    var cashierId     = String(data.CashierID     || data.cashierId     || data.TellerId || "").trim();
    var deviceId      = String(data.DeviceID      || data.deviceId      || "WEB-PORTAL").trim();
    var remarks       = String(data.Remarks       || data.remarks       || "").trim();
    var cashReceived  = parseAmount(
      data.AmountPaid !== undefined ? data.AmountPaid :
      data.amountPaid !== undefined ? data.amountPaid :
      data.paymentAmount
    );
    var withholdingTax = Math.max(parseAmount(data.WithholdingTax || data.withholdingTax || 0) || 0, 0);
    var ewtCertNo      = String(data.EWTCertNo || data.ewtCertNo || "").trim();

    if (!billId)
      return webSalesOut({ ok: false, success: false, error: "BillID is required." });
    if (!accountNo)
      return webSalesOut({ ok: false, success: false, error: "AccountNo is required." });
    if (cashReceived === null || !isFinite(cashReceived) || cashReceived < 0)
      return webSalesOut({ ok: false, success: false, error: "AmountPaid cannot be negative." });
    if (cashReceived <= 0 && withholdingTax <= 0)
      return webSalesOut({ ok: false, success: false, error: "AmountPaid must be greater than 0." });
    if (!paymentMethod)
      return webSalesOut({ ok: false, success: false, error: "PaymentMethod is required." });
    if (!cashierId)
      return webSalesOut({ ok: false, success: false, error: "CashierID is required." });

    // 2. Find Billing row
    var billingSheet  = getBillingSheet();
    var billingData   = billingSheet.getDataRange().getValues();
    if (!billingData || billingData.length <= 1)
      return webSalesOut({ ok: false, success: false, error: "Bill not found." });

    var billingHeaders   = billingData[0].map(function(h) { return String(h || "").trim(); });
    var billIdColIdx     = findHeaderIndex(billingHeaders, ["BillID", "Bill ID"]);
    var acctColIdx       = findHeaderIndex(billingHeaders, ["AccountNo", "Account No", "Account"]);
    var bmColIdx         = findHeaderIndex(billingHeaders, ["BillingMonth", "Billing Month"]);
    var payStatusColIdx  = findHeaderIndex(billingHeaders, ["PaymentStatus", "Payment Status"]);
    var amtPaidColIdx    = findHeaderIndex(billingHeaders, ["AmountPaid", "Amount Paid"]);
    var balanceColIdx    = findHeaderIndex(billingHeaders, ["Balance"]);
    var lastSaleIdColIdx = findHeaderIndex(billingHeaders, ["LastSaleID", "Last Sale ID"]);
    var totalDueColIdx   = findHeaderIndex(billingHeaders, ["TotalAmountDue", "Total Amount Due", "TotalAmount"]);
    // Late-penalty inputs: snapshot the figures the penalty is calculated from.
    var dueDateColIdx        = findHeaderIndex(billingHeaders, ["DueDate", "Due Date"]);
    var currentAmtColIdx     = findHeaderIndex(billingHeaders, ["CurrentAmount", "Current Amount"]);
    var arrearsColIdx        = findHeaderIndex(billingHeaders, ["Arrears"]);
    var surchargesColIdx     = findHeaderIndex(billingHeaders, ["Surcharges"]);
    var discountsColIdx      = findHeaderIndex(billingHeaders, ["Discounts"]);
    var surchargeWaivedColIdx = findHeaderIndex(billingHeaders, ["SurchargeWaived", "Surcharge Waived"]);

    // Find row by BillID (primary) or AccountNo + BillingMonth (fallback)
    var billingRowIndex = -1;
    for (var i = 1; i < billingData.length; i++) {
      var rowBillId = billIdColIdx >= 0 ? String(billingData[i][billIdColIdx] || "").trim() : "";
      if (rowBillId && toCanonical(rowBillId) === toCanonical(billId)) {
        billingRowIndex = i;
        break;
      }
    }
    if (billingRowIndex === -1 && accountNo && billingMonth) {
      for (var i = 1; i < billingData.length; i++) {
        var rowAcct = acctColIdx >= 0 ? String(billingData[i][acctColIdx] || "").trim() : "";
        var rowBm   = bmColIdx   >= 0 ? String(billingData[i][bmColIdx]   || "").trim() : "";
        if (toCanonical(rowAcct) === toCanonical(accountNo) && rowBm === billingMonth) {
          billingRowIndex = i;
          break;
        }
      }
    }
    if (billingRowIndex === -1)
      return webSalesOut({ ok: false, success: false, error: "Bill not found." });

    var billingRow = billingData[billingRowIndex];

    // Read current Billing state
    var existingAmountPaid = amtPaidColIdx  >= 0 ? (parseAmount(billingRow[amtPaidColIdx])  || 0) : 0;
    var currentBalance     = balanceColIdx  >= 0 ? (parseAmount(billingRow[balanceColIdx])  || 0) : 0;
    var totalAmountDue     = totalDueColIdx >= 0 ? (parseAmount(billingRow[totalDueColIdx]) || 0) : 0;
    var currentPayStatus   = payStatusColIdx >= 0
      ? String(billingRow[payStatusColIdx] || "").trim().toUpperCase()
      : "";

    // Block if already fully paid
    if (currentPayStatus === "PAID" && currentBalance <= 0) {
      return webSalesOut({ ok: false, success: false, error: "This bill is already fully paid." });
    }
    if (currentBalance <= 0 && existingAmountPaid > 0) {
      return webSalesOut({ ok: false, success: false, error: "This bill is already fully paid." });
    }

    // Use TotalAmountDue as balance if Balance column is missing or zero on UNPAID bill
    if (currentBalance <= 0 && totalAmountDue > 0 && currentPayStatus !== "PAID") {
      currentBalance = totalAmountDue - existingAmountPaid;
    }

    // ── 2b. Late-payment penalty (lock once, then carry on the row) ─────
    // If PaymentDate > DueDate AND SurchargeWaived != YES, lock 10% × (Current
    // + Arrears + Surcharges − Discounts) into the Billing row's LatePenalty column. On
    // first lock the penalty bumps both TotalAmountDue and Balance so the
    // cashier collects it. On subsequent partial payments the lock is
    // idempotent — Balance already reflects the bumped value, so we don't
    // bump again. Honors `LatePenaltyWaived: "YES"` from the cashier UI.
    var now = new Date();
    var latePenaltyWaiveRequested = String(
      data.LatePenaltyWaived || data.latePenaltyWaived || "NO"
    ).trim().toUpperCase() === "YES";

    var billSnapshotForLP = {
      dueDate:         dueDateColIdx        >= 0 ? billingRow[dueDateColIdx]        : null,
      currentAmount:   currentAmtColIdx     >= 0 ? (parseAmount(billingRow[currentAmtColIdx])     || 0) : 0,
      arrears:         arrearsColIdx        >= 0 ? (parseAmount(billingRow[arrearsColIdx])        || 0) : 0,
      surcharges:      surchargesColIdx     >= 0 ? (parseAmount(billingRow[surchargesColIdx])     || 0) : 0,
      discounts:       discountsColIdx      >= 0 ? (parseAmount(billingRow[discountsColIdx])      || 0) : 0,
      surchargeWaived: surchargeWaivedColIdx >= 0 ? String(billingRow[surchargeWaivedColIdx] || "").trim() : "NO"
    };

    var lpResult = { amount: 0, base: 0, locked: false, waived: false, alreadyApplied: false };
    try {
      lpResult = applyLatePenaltyIfNeeded_(
        billingSheet, billingRowIndex + 1, billSnapshotForLP,
        now, latePenaltyWaiveRequested, cashierId
      );
    } catch (lpEx) {
      Logger.log("applyLatePenaltyIfNeeded_ failed (non-fatal): " + lpEx.toString());
    }

    // Bump TotalAmountDue + currentBalance only on the FIRST lock — repeat
    // payments against the same bill see the already-bumped values in the row.
    if (lpResult.locked && !lpResult.alreadyApplied && lpResult.amount > 0) {
      totalAmountDue = Math.round((totalAmountDue + lpResult.amount) * 100) / 100;
      currentBalance = Math.round((currentBalance + lpResult.amount) * 100) / 100;
      if (totalDueColIdx >= 0) {
        billingSheet.getRange(billingRowIndex + 1, totalDueColIdx + 1).setValue(totalAmountDue);
      }
    }

    // 3. Calculate payment amounts.
    // effectiveAmount = actual cash + withholding tax certificate (BIR Form 2307).
    // The withholding portion is not physical cash but settles the bill equally.
    // AmountPaid on the Sales row records physical cash only; WithholdingTax is
    // stored separately so daily cash counts remain accurate.
    var effectiveAmount = Math.round((cashReceived + withholdingTax) * 100) / 100;
    var amountApplied, changeAmount, newAmountPaid, newBalance, newPaymentStatus;

    if (effectiveAmount < currentBalance) {
      // Partial payment
      amountApplied    = effectiveAmount;
      changeAmount     = 0;
      newAmountPaid    = Math.round((existingAmountPaid + amountApplied) * 100) / 100;
      newBalance       = Math.round((currentBalance - amountApplied) * 100) / 100;
      newPaymentStatus = "PARTIAL";
    } else {
      // Full or over-payment — apply only up to balance
      amountApplied = Math.round(currentBalance * 100) / 100;
      // Cash change = cash received minus the cash-only portion of what was needed
      changeAmount  = Math.max(Math.round((cashReceived - (currentBalance - withholdingTax)) * 100) / 100, 0);
      newAmountPaid    = Math.round((existingAmountPaid + amountApplied) * 100) / 100;
      newBalance       = 0;
      newPaymentStatus = "PAID";
    }

    // 4. Generate SaleID, ReceiptNo, PaymentDate
    var salesSheet   = getWebSalesSheet();
    try { ensureSalesHeaders(); } catch (_eh) { /* non-fatal */ }
    var saleId       = generateSaleID(now);
    var receiptNo    = generateReceiptNo(salesSheet);
    var paymentDate  = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

    // 4b. Slice this payment between the late-penalty bucket and "water".
    // Penalty-first priority: prior Sales rows for this BillID may have
    // already covered some of the locked penalty — only what's still unpaid
    // is taken from this receipt. The remainder is straight water.
    var lockedPenalty = lpResult.amount || 0;
    var priorLatePenaltyCovered = 0;
    if (lockedPenalty > 0) {
      try {
        var sData = salesSheet.getDataRange().getValues();
        if (sData.length > 1) {
          var sH = sData[0].map(function(h){ return String(h || "").trim(); });
          var iSBill = findHeaderIndex(sH, ["BillID", "Bill ID"]);
          var iSLP   = findHeaderIndex(sH, ["LatePenaltyCovered"]);
          if (iSBill >= 0 && iSLP >= 0) {
            for (var s = 1; s < sData.length; s++) {
              if (toCanonical(String(sData[s][iSBill] || "")) === toCanonical(billId)) {
                priorLatePenaltyCovered += parseAmount(sData[s][iSLP]) || 0;
              }
            }
          }
        }
      } catch (_lpe) { /* legacy sheets may lack the column */ }
    }
    var penaltyUnpaid = Math.max(
      Math.round((lockedPenalty - priorLatePenaltyCovered) * 100) / 100,
      0
    );
    var latePenaltyCoveredNow = Math.round(Math.min(amountApplied, penaltyUnpaid) * 100) / 100;
    var waterPortion          = Math.round((amountApplied - latePenaltyCoveredNow) * 100) / 100;

    // 5. Append Sales row using actual sheet headers
    var actualSalesHeaders = salesSheet.getLastColumn() > 0
      ? salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0]
                  .map(function(h) { return String(h || "").trim(); })
      : WEB_SALES_HEADERS;

    var salesRowData = {
      "SaleID":             saleId,
      "ReceiptNo":          receiptNo,
      "BillID":             billId,
      "BillingMonth":       billingMonth,
      "AccountNo":          accountNo,
      "Customer":           customer,
      "Address":            address,
      "MeterNo":            meterNo,
      "AmountPaid":         cashReceived,
      "WithholdingTax":     withholdingTax,
      "EWTCertNo":          ewtCertNo,
      "ArrearsCovered":     0,
      "SurchargesCovered":  0,
      "InstallmentAmount":  0,
      "Advances":           0,
      "ChangeAmount":       changeAmount,
      "PaymentMethod":      paymentMethod,
      "CashierID":          cashierId,
      "DeviceID":           deviceId,
      "PaymentDate":        paymentDate,
      "Remarks":            remarks,
      "LatePenaltyCovered": latePenaltyCoveredNow
    };

    var salesRowToAppend = actualSalesHeaders.map(function(h) {
      return salesRowData.hasOwnProperty(h) ? salesRowData[h] : "";
    });

    salesSheet.appendRow(salesRowToAppend);
    var salesRowNumber = salesSheet.getLastRow();

    // Write segregated collection items for reporting (non-fatal — sheet may not exist yet)
    try {
      if (waterPortion > 0.009) {
        writeCollectionItem_(
          saleId, receiptNo, "WATER_BILL", "Water Bill Payment",
          billId, accountNo, customer,
          1, "bill",
          waterPortion, waterPortion, 0, waterPortion, waterPortion,
          "Water Collection", remarks, paymentDate, cashierId
        );
      }
      if (latePenaltyCoveredNow > 0.009) {
        // Distinct category so the daily summary can total late-payment
        // revenue separately from carried-over Surcharge collections.
        writeCollectionItem_(
          saleId, receiptNo, "LATE_PENALTY", "Late Payment Penalty",
          billId, accountNo, customer,
          1, "bill",
          latePenaltyCoveredNow, latePenaltyCoveredNow, 0, latePenaltyCoveredNow, latePenaltyCoveredNow,
          "Late Payment Collection", remarks, paymentDate, cashierId
        );
      }
    } catch (ciEx) {
      Logger.log("CollectionItems write skipped: " + ciEx.toString());
    }

    // 6. Update Billing row — header-based, only payment fields
    var sheetRow = billingRowIndex + 1;
    if (amtPaidColIdx    >= 0) billingSheet.getRange(sheetRow, amtPaidColIdx    + 1).setValue(newAmountPaid);
    if (balanceColIdx    >= 0) billingSheet.getRange(sheetRow, balanceColIdx    + 1).setValue(newBalance);
    if (payStatusColIdx  >= 0) billingSheet.getRange(sheetRow, payStatusColIdx  + 1).setValue(newPaymentStatus);
    if (lastSaleIdColIdx >= 0) billingSheet.getRange(sheetRow, lastSaleIdColIdx + 1).setValue(saleId);

    // 7. Return full success response
    return webSalesOut({
      ok:                   true,
      success:              true,
      message:              "Payment saved",
      SaleID:               saleId,
      ReceiptNo:            receiptNo,
      BillID:               billId,
      PaymentStatus:        newPaymentStatus,
      AmountApplied:        amountApplied,
      AmountReceived:       cashReceived,
      WithholdingTax:       withholdingTax,
      EWTCertNo:            ewtCertNo,
      ChangeAmount:         changeAmount,
      Balance:              newBalance,
      BillingRow:           sheetRow,
      SalesRow:             salesRowNumber,
      PaymentDate:          paymentDate,
      // Late-payment penalty info for the receipt UI
      LatePenaltyLocked:    lockedPenalty,
      LatePenaltyCovered:   latePenaltyCoveredNow,
      LatePenaltyWaived:    lpResult.waived ? "YES" : "NO",
      LatePenaltyBase:      lpResult.base || 0
    });

  } catch (ex) {
    Logger.log("handleSaveWebSale error: " + ex.toString());
    return webSalesOut({ ok: false, success: false, error: ex.toString() });
  }
}

// ============================================================
// WEB CASHIERING — parseWebSalesRequest
// Accepts JSON or URL-encoded body. Also handles text/plain (CORS workaround).
// ============================================================

function parseWebSalesRequest(e, fallbackBody) {
  var body   = {};
  var params = {};

  if (e && e.parameter) {
    params = e.parameter;
    Object.keys(params).forEach(function(k) { body[k] = params[k]; });
  }

  // postData overrides params — handles application/json, text/plain, and URL-encoded
  if (e && e.postData && e.postData.contents) {
    var parsed = {};
    var ct = (e.postData.type || "").toLowerCase();
    if (ct.indexOf("application/json") >= 0 || e.postData.contents.trim().charAt(0) === "{") {
      try { parsed = JSON.parse(e.postData.contents); } catch (ex) {}
    } else {
      try { parsed = parseUrlEncoded(e.postData.contents); } catch (ex) {}
    }
    // Fallback: if content-type is text/plain but content looks like JSON
    if (!Object.keys(parsed).length) {
      try { parsed = JSON.parse(e.postData.contents); } catch (ex) {}
    }
    Object.keys(parsed).forEach(function(k) { body[k] = parsed[k]; });
  } else if (fallbackBody) {
    Object.keys(fallbackBody).forEach(function(k) { body[k] = fallbackBody[k]; });
  }

  function get(keys, def) {
    for (var k = 0; k < keys.length; k++) {
      if (body[keys[k]] !== undefined && body[keys[k]] !== "") return body[keys[k]].toString().trim();
    }
    return def !== undefined ? def : "";
  }

  var accountNo  = get(["AccountNo", "accountNo", "account_no"]);
  var amountPaid = parseNumberSafe(body["AmountPaid"] || body["amountPaid"] || body["amount"] || 0);

  if (!accountNo) return { ok: false, error: "AccountNo is required for web sale" };
  if (amountPaid <= 0) return { ok: false, error: "AmountPaid must be greater than zero" };

  var now = new Date();
  return {
    ok:                true,
    accountNo:         accountNo,
    customer:          get(["Customer", "customer", "CustomerName"]),
    address:           get(["Address",  "address"]),
    meterNo:           get(["MeterNo",  "meterNo",  "meter_no"]),
    billID:            get(["BillID",   "billID",   "bill_id"]),
    billingMonth:      normalizeBillingMonth(get(["BillingMonth", "billingMonth"])),
    amountPaid:        amountPaid,
    arrearsCovered:    parseNumberSafe(body["ArrearsCovered"]    || body["arrearsCovered"]    || 0),
    surchargesCovered: parseNumberSafe(body["SurchargesCovered"] || body["surchargesCovered"] || 0),
    installmentAmount: parseNumberSafe(body["InstallmentAmount"] || body["installmentAmount"] || 0),
    advances:          parseNumberSafe(body["Advances"]          || body["advances"]          || 0),
    changeAmount:      parseNumberSafe(body["ChangeAmount"]      || body["changeAmount"]      || 0),
    paymentMethod:     get(["PaymentMethod", "paymentMethod"], "CASH").toUpperCase(),
    cashierID:         get(["CashierID",     "cashierID",  "cashier_id"]),
    deviceID:          get(["DeviceID",      "deviceID",   "device_id"]),
    receiptNo:         get(["ReceiptNo",     "receiptNo",  "receipt_no"]),
    paymentDate:       get(["PaymentDate",   "paymentDate"],
                           Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss")),
    remarks:           get(["Remarks", "remarks", "Notes", "notes"])
  };
}

function webSalesOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ============================================================
// SHEET ACCESSORS
// ============================================================

function getCustomerSheet() {
  var ss = getSpreadsheet();

  if (WEB_CUSTOMER_SHEET_GID) {
    var byGid = getSheetByGid(ss, WEB_CUSTOMER_SHEET_GID);
    if (byGid) return byGid;
  }

  for (var i = 0; i < WEB_CUSTOMER_FALLBACK_NAMES.length; i++) {
    var sh = ss.getSheetByName(WEB_CUSTOMER_FALLBACK_NAMES[i]);
    if (sh) return sh;
  }

  throw new Error("Customer sheet not found. Expected: " + WEB_CUSTOMER_FALLBACK_NAMES.join(" or "));
}

function getReadingsSheet() {
  var ss = getSpreadsheet();
  var sh = ss.getSheetByName(SHEET_READINGS);
  if (!sh) throw new Error("Sheet not found: " + SHEET_READINGS);
  return sh;
}

function getBillingSheet() {
  var ss = getSpreadsheet();

  if (WEB_BILLING_SHEET_GID) {
    var byGid = getSheetByGid(ss, WEB_BILLING_SHEET_GID);
    if (byGid) return byGid;
  }

  var sh = ss.getSheetByName(WEB_BILLING_FALLBACK_NAME);
  if (!sh) throw new Error("Billing sheet not found. Expected: " + WEB_BILLING_FALLBACK_NAME);
  return sh;
}

// Columns appended on demand for the monthly-amortization redesign.
// ClientClaimedArrears/Installment capture what the mobile app sent so we
// can audit divergence after the server-authoritative computation lands.
var NEW_BILLING_COLUMNS = [
  "InstallmentBreakdown",
  "ArrearsBreakdown",
  "SurchargeBreakdown",
  "AdvancesBreakdown",
  "ClientClaimedArrears",
  "ClientClaimedInstallment",
  "ClientClaimedSurcharges",
  "ClientClaimedAdvances",
  "ServerComputedArrears",
  "ServerComputedInstallment",
  "ServerComputedSurcharges",
  "ServerComputedAdvances",
  // Late-payment penalty (computed at cashier time, locked once on first
  // late touch). LatePenaltyBase records the (Current + Arrears + Surcharges)
  // figure the 10% was applied to so the calculation is auditable later.
  "LatePenalty",
  "LatePenaltyBase",
  "LatePenaltyAppliedAt",
  "LatePenaltyWaived",
  "LatePenaltyWaivedBy",
  // Admin promo applied at bill generation. PromoDiscount is the peso amount
  // ADDED to the bill's Discounts column. PromoApplied carries the JSON
  // snapshot {promoId, name, type, amount, computedDiscount, appliedAt} so
  // backfill is idempotent and we can audit which promo touched which bill.
  "PromoApplied",
  "PromoDiscount",
  // Informational "REMAINING OBLIGATIONS" figures persisted at bill-save
  // time so a later reprint shows the exact section originally printed
  // instead of a live (possibly drifted) recomputation. See handleAddBill.
  "ReferencePayables",
  "FuturePayablesBalance"
];

// ── Promos sheet (admin-managed monthly discounts) ────────────────
function getPromosSheet_() {
  var ss = getSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME_PROMOS);
  if (!sh) {
    // Create on demand so a fresh deploy doesn't require manual sheet creation.
    sh = ss.insertSheet(SHEET_NAME_PROMOS);
    sh.getRange(1, 1, 1, PROMOS_HEADERS.length).setValues([PROMOS_HEADERS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function ensurePromosHeaders_() {
  try {
    var sheet = getPromosSheet_();
    if (!sheet) return;
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, PROMOS_HEADERS.length).setValues([PROMOS_HEADERS]);
      sheet.setFrozenRows(1);
      return;
    }
    var lastCol = sheet.getLastColumn();
    var existing = lastCol > 0
      ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h){ return String(h || "").trim(); })
      : [];
    PROMOS_HEADERS.forEach(function(col) {
      if (existing.indexOf(col) < 0) {
        lastCol++;
        sheet.getRange(1, lastCol).setValue(col);
        existing.push(col);
      }
    });
  } catch (e) {
    Logger.log("ensurePromosHeaders_ skipped: " + e.message);
  }
}

/**
 * Returns the single Active promo for the given BillingMonth, or null if
 * none. The "one Active per month" constraint is enforced on add/toggle, but
 * this picks the most recently modified row as a tiebreaker if the rule is
 * ever violated by direct sheet editing.
 *
 * @param {String} billingMonth — 'yyyy-MM' format
 * @return {Object|null} { rowNumber, PromoID, Name, BillingMonth, Type, Amount, Cap, EligibleStatus }
 */
function getActivePromoForMonth_(billingMonth) {
  var month = String(billingMonth || "").trim();
  if (!month) return null;
  try {
    ensurePromosHeaders_();
    var sheet = getPromosSheet_();
    if (!sheet || sheet.getLastRow() < 2) return null;
    var data = sheet.getDataRange().getValues();
    var H = data[0].map(function(h){ return String(h || "").trim(); });
    var iId      = findHeaderIndex(H, ["PromoID"]);
    var iName    = findHeaderIndex(H, ["Name"]);
    var iDesc    = findHeaderIndex(H, ["Description"]);
    var iMonth   = findHeaderIndex(H, ["BillingMonth"]);
    var iType    = findHeaderIndex(H, ["Type"]);
    var iAmount  = findHeaderIndex(H, ["Amount"]);
    var iCap     = findHeaderIndex(H, ["Cap"]);
    var iEligSt  = findHeaderIndex(H, ["EligibleStatus"]);
    var iActive  = findHeaderIndex(H, ["Active"]);
    var iLastMod = findHeaderIndex(H, ["LastModifiedDate"]);
    if (iId < 0 || iMonth < 0 || iActive < 0) return null;
    var candidates = [];
    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var rMonth = String(row[iMonth] || "").trim();
      if (normalizeBillingMonth(rMonth) !== normalizeBillingMonth(month)) continue;
      var rActive = String(row[iActive] || "").trim().toUpperCase();
      if (rActive !== "YES") continue;
      candidates.push({
        rowNumber:      i + 1,
        PromoID:        String(row[iId] || "").trim(),
        Name:           iName    >= 0 ? String(row[iName] || "").trim() : "",
        Description:    iDesc    >= 0 ? String(row[iDesc] || "").trim() : "",
        BillingMonth:   normalizeBillingMonth(rMonth),
        Type:           iType    >= 0 ? String(row[iType] || "FIXED").trim().toUpperCase() : "FIXED",
        Amount:         iAmount  >= 0 ? (parseNumberSafe(row[iAmount]) || 0) : 0,
        Cap:            iCap     >= 0 ? (parseNumberSafe(row[iCap]) || 0) : 0,
        EligibleStatus: iEligSt  >= 0 ? String(row[iEligSt] || "Active").trim() : "Active",
        lastMod:        iLastMod >= 0 ? String(row[iLastMod] || "").trim() : ""
      });
    }
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    // Tiebreaker — most recently modified wins.
    candidates.sort(function(a, b) { return (b.lastMod || "").localeCompare(a.lastMod || ""); });
    return candidates[0];
  } catch (e) {
    Logger.log("getActivePromoForMonth_ error: " + e.message);
    return null;
  }
}

/**
 * Compute the peso discount a promo would apply to a bill. Promo ONLY
 * touches the CURRENT MONTH'S water consumption charge — never Arrears,
 * Surcharges, Installment, or any other payable. The "water subtotal"
 * passed in is therefore:
 *
 *     waterSubtotal = CurrentAmount
 *
 * (Arrears and Surcharges are penalties for past non-payment and stay
 * full-price; Installment / amortization for Installation Fees, Pipe Hose,
 * etc. are separate payment plans and stay full-price.)
 *
 *   FIXED   → promo.Amount, capped at (waterSubtotal − existingDiscounts)
 *   PERCENT → waterSubtotal × (promo.Amount/100), capped at promo.Cap
 *             (if Cap > 0), then capped at (waterSubtotal − existingDiscounts)
 *
 * Subtracting existingDiscounts from the ceiling ensures the promo can
 * never bite past the current-due even when the bill already had a
 * manual Discount entered at creation time.
 *
 * @param {Object} promo               { Type, Amount, Cap }
 * @param {Number} waterSubtotal       CurrentAmount (current month water charge only)
 * @param {Number} existingDiscounts   any Discount already on the bill (0 for new bills)
 */
function computePromoDiscountForBill_(promo, waterSubtotal, existingDiscounts) {
  if (!promo) return 0;
  var type = String(promo.Type || "FIXED").toUpperCase();
  var promoAmount = parseNumberSafe(promo.Amount) || 0;
  if (promoAmount <= 0) return 0;

  var subtotal = Math.max(parseNumberSafe(waterSubtotal) || 0, 0);
  var prior    = Math.max(parseNumberSafe(existingDiscounts) || 0, 0);
  var ceiling  = Math.max(subtotal - prior, 0);
  if (ceiling <= 0) return 0;

  var amt = 0;
  if (type === "PERCENT") {
    amt = subtotal * (promoAmount / 100);
    var cap = parseNumberSafe(promo.Cap) || 0;
    if (cap > 0 && amt > cap) amt = cap;
  } else {
    amt = promoAmount;
  }

  if (amt > ceiling) amt = ceiling;
  if (amt < 0) amt = 0;
  return Math.round(amt * 100) / 100;
}

/**
 * Read the AccountCategory for an AccountNo from CustomerDetails. Returns
 * "Active" / "Inactive" / "Temporary DC" / "Disconnected" or "" if not
 * found. AccountCategory is the operational lifecycle field promos gate
 * on; AccountStatus (which holds approval state like "Approved") is a
 * separate concept and is NOT used for promo eligibility. Header names
 * fall back to legacy aliases so older sheet schemas still resolve.
 *
 * Light-weight scan — fine for one call per bill generation. If perf
 * matters later, add a script-cache layer.
 */
function lookupCustomerStatus_(accountNo) {
  var acc = String(accountNo || "").trim();
  if (!acc) return "";
  try {
    var sheet = getCustomerSheet();
    if (!sheet || sheet.getLastRow() < 2) return "";
    var data = sheet.getDataRange().getValues();
    var H = data[0].map(function(h){ return String(h || "").trim(); });
    var iAcct = findHeaderIndex(H, ["AccountNo", "Account No", "Account"]);
    // AccountCategory takes precedence; AccountStatus/Status are kept as
    // legacy fallbacks so a sheet missing the new column still resolves
    // to *something* rather than always returning "" (ineligible).
    var iCat = findHeaderIndex(H, ["AccountCategory", "Category", "AccountStatus", "Status"]);
    if (iAcct < 0 || iCat < 0) return "";
    for (var i = 1; i < data.length; i++) {
      var rAcc = String(data[i][iAcct] || "").trim();
      if (rAcc.toLowerCase() === acc.toLowerCase()) {
        return String(data[i][iCat] || "").trim();
      }
    }
  } catch (e) {
    Logger.log("lookupCustomerStatus_ error: " + e.message);
  }
  return "";
}

/**
 * Generate a unique PromoID. Mirrors the BillID / SaleID pattern.
 */
function generatePromoID_(now) {
  var d = now || new Date();
  return "PRM-" + Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyyMMdd-HHmmss") +
         "-" + String(Math.floor(Math.random() * 9000 + 1000));
}

// Append any missing columns to the Billing sheet (non-destructive).
function ensureBillingHeaders_() {
  try {
    var sheet = getBillingSheet();
    if (!sheet) return;
    var lastCol = sheet.getLastColumn();
    if (lastCol === 0) return; // empty sheet — nothing to extend
    var existing = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
                        .map(function(h){ return String(h || "").trim(); });
    NEW_BILLING_COLUMNS.forEach(function(col) {
      if (existing.indexOf(col) < 0) {
        lastCol++;
        sheet.getRange(1, lastCol).setValue(col);
        existing.push(col);
      }
    });
  } catch (e) {
    Logger.log("ensureBillingHeaders_ skipped: " + e.message);
  }
}

function getWebSalesSheet() {
  var ss = getSpreadsheet();

  if (WEB_SALES_SHEET_GID) {
    var byGid = getSheetByGid(ss, WEB_SALES_SHEET_GID);
    if (byGid) return byGid;
  }

  var sh = ss.getSheetByName(WEB_SALES_FALLBACK_NAME);
  if (!sh) throw new Error("Sales sheet not found. Expected: " + WEB_SALES_FALLBACK_NAME);
  return sh;
}

function getUsersSheet() {
  var ss = getSpreadsheet();
  var sh = ss.getSheetByName(SHEET_USERS);
  if (!sh) throw new Error("Sheet not found: " + SHEET_USERS);
  return sh;
}

function getAppControlSheet() {
  var ss = getSpreadsheet();
  var sh = ss.getSheetByName(SHEET_APPCONTROL);
  if (!sh) throw new Error("Sheet not found: " + SHEET_APPCONTROL);
  return sh;
}

function getSpreadsheet() {
  if (WEB_SALES_SPREADSHEET_ID && WEB_SALES_SPREADSHEET_ID.length > 20) {
    return SpreadsheetApp.openById(WEB_SALES_SPREADSHEET_ID);
  }
  return SpreadsheetApp.getActiveSpreadsheet();
}

function getSheetByGid(ss, gid) {
  var numGid = parseInt(gid, 10);
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getSheetId() === numGid) return sheets[i];
  }
  return null;
}

// ============================================================
// ID GENERATORS
// ============================================================

function generateReadingID(now) {
  var dt   = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMdd-HHmmss");
  var rand = Math.floor(Math.random() * 900 + 100);
  return "RDG-" + dt + "-" + rand;
}

function generateBillID(now) {
  var dt   = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMdd-HHmmss");
  var rand = Math.floor(Math.random() * 900 + 100);
  return "BILL-" + dt + "-" + rand;
}

function generateSaleID(now) {
  var dt   = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyyMMdd-HHmmss");
  var rand = Math.floor(Math.random() * 900 + 100);
  return "SALE-" + dt + "-" + rand;
}

// ============================================================
// generateReceiptNo (NEW)
// Returns OR-YYYYMMDD-NNNNNN where NNNNNN is a daily sequence.
// Scans existing ReceiptNo values in Sales sheet for today's date.
// Falls back to OR-YYYYMMDD-HHmmss-RRR if ReceiptNo column not found.
// ============================================================

function generateReceiptNo(salesSheet) {
  try {
    var ss      = getSpreadsheet();
    var tz      = ss.getSpreadsheetTimeZone();
    var now     = new Date();
    var dateStr = Utilities.formatDate(now, tz, "yyyyMMdd");

    if (salesSheet && salesSheet.getLastRow() > 1) {
      var hdrs = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0]
                           .map(function(h) { return String(h || "").trim(); });
      var rnIdx = findHeaderIndex(hdrs, ["ReceiptNo", "Receipt No", "Receipt Number"]);
      if (rnIdx >= 0) {
        var lastRow  = salesSheet.getLastRow();
        var rnValues = salesSheet.getRange(2, rnIdx + 1, lastRow - 1, 1).getValues();
        var maxSeq   = 0;
        for (var r = 0; r < rnValues.length; r++) {
          var rn = String(rnValues[r][0] || "").trim();
          var m  = rn.match(/^OR-(\d{8})-(\d+)$/);
          if (m && m[1] === dateStr) {
            var seq = parseInt(m[2], 10);
            if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
          }
        }
        var seqStr = String(maxSeq + 1);
        while (seqStr.length < 6) seqStr = "0" + seqStr;
        return "OR-" + dateStr + "-" + seqStr;
      }
    }

    // Fallback: timestamp-safe unique receipt
    var timeStr = Utilities.formatDate(now, tz, "HHmmss");
    var rand    = String(Math.floor(Math.random() * 1000));
    while (rand.length < 3) rand = "0" + rand;
    return "OR-" + dateStr + "-" + timeStr + "-" + rand;

  } catch (ex) {
    var n = new Date();
    var mo = String(n.getMonth() + 1); if (mo.length < 2) mo = "0" + mo;
    var dd = String(n.getDate());      if (dd.length < 2) dd = "0" + dd;
    var rnd = String(Math.floor(Math.random() * 1000));
    while (rnd.length < 3) rnd = "0" + rnd;
    return "OR-" + n.getFullYear() + mo + dd + "-" + n.getTime() + "-" + rnd;
  }
}

// ============================================================
// NORMALIZATION HELPERS
// ============================================================

function normalizeBillingMonth(value) {
  if (!value) return "";
  var s = value.toString().trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.substring(0, 7);
  try {
    var d = new Date(s);
    if (!isNaN(d.getTime())) {
      return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2);
    }
  } catch (e) {}
  return "";
}

function normalizeDateYMD(value) {
  if (!value) return "";
  var s = value.toString().trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  try {
    var d = new Date(s);
    if (!isNaN(d.getTime())) {
      return d.getFullYear() + "-" +
             ("0" + (d.getMonth() + 1)).slice(-2) + "-" +
             ("0" + d.getDate()).slice(-2);
    }
  } catch (e) {}
  return "";
}

function parseNumberSafe(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return value;
  var s = value.toString().replace(/[^0-9.\-]/g, "");
  var n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

// ============================================================
// SHEET HEADER HELPERS
// ============================================================

function ensureReadingsHeaders(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(READINGS_HEADERS);
    return;
  }
  var firstRow = sheet.getRange(1, 1, 1,
      Math.max(sheet.getLastColumn(), READINGS_HEADERS.length)).getValues()[0];
  var isEmpty = firstRow.every(function(v) { return v.toString().trim() === ""; });
  if (isEmpty) {
    sheet.getRange(1, 1, 1, READINGS_HEADERS.length).setValues([READINGS_HEADERS]);
    return;
  }
  for (var i = 0; i < READINGS_HEADERS.length; i++) {
    if ((firstRow[i] || "").toString().trim() !== READINGS_HEADERS[i]) {
      Logger.log("WARNING: Readings col " + (i + 1) +
                 " expected '" + READINGS_HEADERS[i] + "' but found '" + firstRow[i] + "'");
    }
  }
}

function getHeaderMap(headerRow) {
  var map = {};
  headerRow.forEach(function(h, i) {
    var name = h.toString().trim();
    if (name) map[name] = i;
  });
  return map;
}

// ============================================================
// FAST LOOKUP HELPERS
// Reading one column is ~5-20x faster than getDataRange() on a
// wide sheet because we don't ship every column across the
// Apps Script <-> Sheets boundary. All helpers preserve the
// original "trim + lowercase compare" semantics so callers get
// identical behavior to the previous full-sheet scans.
// ============================================================

// Find a single row where the cell at `columnIndex` (0-based) trim-equals
// `value` (case-insensitive by default).
//   opts.caseSensitive (default false)
//   opts.lastOnly      (default false) — return the LAST/highest matching row
// Returns 1-based sheet row, or -1 if not found.
function findRowByColumnEq_(sheet, columnIndex, value, opts) {
  if (!sheet || columnIndex < 0) return -1;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  var needle = String(value == null ? "" : value).trim();
  if (!needle) return -1;
  opts = opts || {};
  var caseSensitive = opts.caseSensitive === true;
  var lastOnly      = opts.lastOnly === true;
  if (!caseSensitive) needle = needle.toLowerCase();

  var col = sheet.getRange(2, columnIndex + 1, lastRow - 1, 1).getValues();
  if (lastOnly) {
    for (var j = col.length - 1; j >= 0; j--) {
      var v = String(col[j][0] == null ? "" : col[j][0]).trim();
      if (!caseSensitive) v = v.toLowerCase();
      if (v === needle) return j + 2;
    }
  } else {
    for (var k = 0; k < col.length; k++) {
      var w = String(col[k][0] == null ? "" : col[k][0]).trim();
      if (!caseSensitive) w = w.toLowerCase();
      if (w === needle) return k + 2;
    }
  }
  return -1;
}

// Return all 1-based row numbers where column[columnIndex] trim-equals value.
// Order: top-down (ascending row). Pass opts.lastOnly to reverse iteration.
function findAllRowsByColumnEq_(sheet, columnIndex, value, opts) {
  if (!sheet || columnIndex < 0) return [];
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var needle = String(value == null ? "" : value).trim();
  if (!needle) return [];
  opts = opts || {};
  var caseSensitive = opts.caseSensitive === true;
  if (!caseSensitive) needle = needle.toLowerCase();

  var col = sheet.getRange(2, columnIndex + 1, lastRow - 1, 1).getValues();
  var rows = [];
  for (var j = 0; j < col.length; j++) {
    var v = String(col[j][0] == null ? "" : col[j][0]).trim();
    if (!caseSensitive) v = v.toLowerCase();
    if (v === needle) rows.push(j + 2);
  }
  return rows;
}

// Read a single sheet row (1-based) and return it as a header-keyed object.
// `headers` is optional; pass it to avoid a second header read when you
// already have one. Returns null on out-of-range rows.
function readRowAsObject_(sheet, rowNum, headers) {
  if (!sheet || rowNum < 2) return null;
  var lastCol = (headers && headers.length) || sheet.getLastColumn();
  var row = sheet.getRange(rowNum, 1, 1, lastCol).getValues()[0];
  var hdr = headers || sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  return rowToObject(hdr, row);
}

// Read the entire header row of `sheet` as an array of trimmed strings.
function readHeaders_(sheet) {
  if (!sheet) return [];
  var lastCol = sheet.getLastColumn();
  if (lastCol < 1) return [];
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0];
}

// Returns the first key from h that exists in the list, or -1
function firstDefined(h, keys) {
  for (var i = 0; i < keys.length; i++) {
    if (h[keys[i]] !== undefined) return h[keys[i]];
  }
  return -1;
}

function rowToObject(headers, row) {
  var obj = {};
  for (var j = 0; j < headers.length; j++) {
    var key = headers[j].toString().trim();
    if (key) obj[key] = row[j] !== undefined ? row[j] : "";
  }
  return obj;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================================
// calculateSurcharge
// Returns 0 if SurchargeWaived = "YES".
// Returns arrears * 10% if DueDate has passed.
// ============================================================

// ============================================================
// CUSTOMER RECORDS — all data for one AccountNo
// GET ?op=getcustomerrecords&AccountNo=xxx
// ============================================================

function getSheetRowsByAccountNo(sheet, accountNo) {
  var data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];
  var headers = data[0];
  var acctIdx = -1;
  for (var j = 0; j < headers.length; j++) {
    var h = headers[j].toString().trim().toLowerCase().replace(/[^a-z0-9]/g, "");
    if (h === "accountno") { acctIdx = j; break; }
  }
  if (acctIdx < 0) return [];
  var target = accountNo.toLowerCase();
  var rows = [];
  for (var i = 1; i < data.length; i++) {
    var row = data[i];
    var acct = (row[acctIdx] || "").toString().trim().toLowerCase();
    if (acct !== target) continue;
    var hasData = false;
    for (var k = 0; k < row.length; k++) {
      if (row[k] !== "" && row[k] !== null && row[k] !== undefined) { hasData = true; break; }
    }
    if (hasData) rows.push(rowToObject(headers, row));
  }
  return rows;
}

// Safe text: always returns a string, never throws.
function safeText_(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

// Converts any BillingMonth cell value (Date object, ISO string, YYYY-MM, etc.)
// to a sortable/displayable "YYYY-MM" string.
function normalizeBillingMonth_(value) {
  if (value === null || value === undefined || value === '') return '';
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM');
  }
  var text = String(value).trim();
  if (/^\d{4}-\d{2}$/.test(text)) return text;
  var parsed = new Date(text);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'yyyy-MM');
  }
  return text;
}

// Converts any date/timestamp cell value to a numeric ms timestamp for sorting.
function toTime_(value) {
  if (!value) return 0;
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return value.getTime();
  }
  var parsed = new Date(String(value).trim());
  if (!isNaN(parsed.getTime())) return parsed.getTime();
  return 0;
}

function handleGetCustomerRecords(params) {
  var accountNo = (params.AccountNo || params.accountNo || "").toString().trim();
  if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo required" });

  try {
    var custData = getCustomerSheet().getDataRange().getValues();
    var customer = null;
    var target = accountNo.toLowerCase();
    for (var i = 1; i < custData.length; i++) {
      var obj = rowToObject(custData[0], custData[i]);
      addCustomerAliases(obj);
      if ((obj.AccountNo || "").toString().trim().toLowerCase() === target) { customer = obj; break; }
    }
    if (!customer) return jsonResponse({ ok: false, error: "Customer not found: " + accountNo });

    var billings = getSheetRowsByAccountNo(getBillingSheet(), accountNo);
    billings.sort(function(a, b) {
      return normalizeBillingMonth_(b.BillingMonth).localeCompare(normalizeBillingMonth_(a.BillingMonth));
    });

    var readings = getSheetRowsByAccountNo(getReadingsSheet(), accountNo);
    readings.sort(function(a, b) {
      return toTime_(b.Timestamp || b.ReadingDate || b.BillingMonth) -
             toTime_(a.Timestamp || a.ReadingDate || a.BillingMonth);
    });

    var sales = getSheetRowsByAccountNo(getWebSalesSheet(), accountNo);
    sales.sort(function(a, b) {
      return toTime_(b.PaymentDate || b.Timestamp) - toTime_(a.PaymentDate || a.Timestamp);
    });

    // Water billing summary
    var totalUnpaid = 0, unpaidCount = 0, partialCount = 0, paidCount = 0;
    var latestMonth = "", latestStatus = "";
    for (var n = 0; n < billings.length; n++) {
      var b = billings[n];
      var st = (b.PaymentStatus || b.Status || "UNPAID").toString().trim().toUpperCase();
      var bal = parseNumberSafe(b.Balance);
      var due = parseNumberSafe(b.TotalAmountDue);
      if (st === "UNPAID")       { unpaidCount++;  totalUnpaid += (bal > 0 ? bal : due); }
      else if (st === "PARTIAL") { partialCount++; totalUnpaid += bal; }
      else if (st === "PAID")    { paidCount++; }
      if (!latestMonth)  latestMonth  = normalizeBillingMonth_(b.BillingMonth);
      if (!latestStatus) latestStatus = st;
    }

    // CustomerPayables — fetch and compute per-type summary
    var payables = [];
    var payablesByType = {};
    var totalPayablesBalance = 0;
    try {
      var cpSheet = getCustomerPayablesSheet_();
      if (cpSheet && cpSheet.getLastRow() >= 2) {
        payables = getSheetRowsByAccountNo(cpSheet, accountNo);
        payables.sort(function(a, b) { return toTime_(b.CreatedDate) - toTime_(a.CreatedDate); });
        for (var p = 0; p < payables.length; p++) {
          var pr   = payables[p];
          var pSt  = (pr.Status || "").toString().trim().toUpperCase();
          if (pSt === "CANCELLED") continue;
          var pType = (pr.PayableType || "OTHER").toString().trim().toUpperCase();
          var pNet  = parseNumberSafe(pr.NetAmount) || parseNumberSafe(pr.GrossAmount) || 0;
          var pPaid = parseNumberSafe(pr.AmountPaid) || 0;
          var pBal  = parseNumberSafe(pr.Balance);
          if (pBal === null || isNaN(pBal) || pBal < 0) pBal = Math.max(pNet - pPaid, 0);
          // Recompute balance when stored as 0 but record is still UNPAID/PARTIAL (stale Balance cell)
          if (pBal <= 0.009 && pSt !== "PAID" && pNet > pPaid + 0.009) pBal = Math.max(pNet - pPaid, 0);
          if (!payablesByType[pType]) {
            payablesByType[pType] = { payableType: pType, totalAmount: 0, totalPaid: 0, totalBalance: 0 };
          }
          payablesByType[pType].totalAmount  += pNet;
          payablesByType[pType].totalPaid    += pPaid;
          payablesByType[pType].totalBalance += pBal;
          totalPayablesBalance               += pBal;
        }
      }
    } catch (cpEx) {
      Logger.log("CustomerPayables fetch error in getcustomerrecords: " + cpEx.message);
    }

    var payablesSummary = [];
    for (var key in payablesByType) { payablesSummary.push(payablesByType[key]); }

    return jsonResponse({
      ok: true, success: true,
      customer: customer,
      billings: billings,
      readings: readings,
      sales: sales,
      payables: payables,
      payablesSummary: payablesSummary,
      summary: {
        totalUnpaidBalance:   Math.round(totalUnpaid          * 100) / 100,
        unpaidCount:          unpaidCount,
        partialCount:         partialCount,
        paidCount:            paidCount,
        latestBillingMonth:   latestMonth,
        latestPaymentStatus:  latestStatus,
        totalPayablesBalance: Math.round(totalPayablesBalance * 100) / 100
      }
    });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "getcustomerrecords: " + ex.message });
  }
}

// ============================================================
// DAILY SALES SUMMARY — handleGetDailySalesSummary
// ============================================================

// Normalises a raw PaymentMethod cell to a canonical display name.
function normalizePaymentMethod_(value) {
  var v = String(value || '').trim().toUpperCase();
  if (v === 'CASH') return 'Cash';
  if (v === 'GCASH') return 'GCash';
  if (v === 'BANK TRANSFER' || v === 'BANK') return 'Bank Transfer';
  if (v === 'CHECK' || v === 'CHEQUE') return 'Check';
  if (v === '') return 'Others';
  return v.charAt(0) + v.slice(1).toLowerCase();
}

// Returns 'yyyy-MM-dd' from a Date object, ISO string, or any parseable value.
function toDateYMD_(value) {
  if (!value) return '';
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var text = String(value).trim();
  var m = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  var parsed = new Date(text);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return text;
}

function buildEmptySummary_() {
  return {
    totalCollected:  0,
    paymentCount:    0,
    totalChange:     0,
    netApplied:      0,
    totalAdvances:   0,
    totalDiscounts:  0,
    cash:            0,
    gcash:           0,
    bankTransfer:    0,
    check:           0,
    others:          0
  };
}

function handleGetDailySalesSummary(params) {
  var dateParam = (params.date || '').toString().trim();
  if (!dateParam) {
    dateParam = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }

  try {
    var sheet = getWebSalesSheet();
    var data  = sheet.getDataRange().getValues();
    if (data.length <= 1) {
      return jsonResponse({ ok: true, date: dateParam, summary: buildEmptySummary_(), rows: [], cashiers: [], collectionBreakdown: buildEmptyBreakdown_() });
    }

    var headers     = data[0];
    var rows        = [];
    var cashiersSet = {};

    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var hasData = false;
      for (var k = 0; k < row.length; k++) {
        if (row[k] !== '' && row[k] !== null && row[k] !== undefined) { hasData = true; break; }
      }
      if (!hasData) continue;

      var obj     = rowToObject(headers, row);
      var rowDate = toDateYMD_(obj.PaymentDate || obj.Timestamp || '');
      if (rowDate !== dateParam) continue;

      var payDateVal = obj.PaymentDate || obj.Timestamp;
      var timeStr = '';
      if (payDateVal) {
        if (Object.prototype.toString.call(payDateVal) === '[object Date]' && !isNaN(payDateVal.getTime())) {
          timeStr = Utilities.formatDate(payDateVal, Session.getScriptTimeZone(), 'HH:mm:ss');
        } else {
          var parsedDate = new Date(String(payDateVal).trim());
          if (!isNaN(parsedDate.getTime())) {
            timeStr = Utilities.formatDate(parsedDate, Session.getScriptTimeZone(), 'HH:mm:ss');
          }
        }
      }

      var amountPaid     = parseNumberSafe(obj.AmountPaid)      || 0;
      var changeAmt      = parseNumberSafe(obj.ChangeAmount)     || 0;
      var advances       = parseNumberSafe(obj.Advances)         || 0;
      var discountAmount = parseNumberSafe(obj.DiscountAmount)   || 0;
      var grossAmount    = parseNumberSafe(obj.GrossAmount)      || 0;
      var netAmount      = parseNumberSafe(obj.NetAmount)        || 0;
      var quantity       = parseNumberSafe(obj.Quantity)         || 0;
      var unitPrice      = parseNumberSafe(obj.UnitPrice)        || 0;
      var arrearsCovered    = parseNumberSafe(obj.ArrearsCovered    || obj.arrearsCovered)    || 0;
      var surchargesCovered = parseNumberSafe(obj.SurchargesCovered || obj.surchargesCovered) || 0;
      var latePenaltyCovered = parseNumberSafe(obj.LatePenaltyCovered || obj.latePenaltyCovered) || 0;
      var installmentAmount = parseNumberSafe(obj.InstallmentAmount || obj.installmentAmount) || 0;
      var waterAmount       = parseNumberSafe(obj.WaterAmount       || obj.waterAmount)       || 0;
      var payablesAmount    = parseNumberSafe(obj.PayablesAmount    || obj.payablesAmount)    || 0;
      var payablesBreakdown = safeText_(obj.PayablesBreakdown || obj.payablesBreakdown || '');
      var normMethod     = normalizePaymentMethod_(obj.PaymentMethod || '');
      var cashier        = safeText_(obj.CashierID);

      // Infer collection type for legacy rows that predate CollectionType column
      var rawCollType = safeText_(obj.CollectionType).toUpperCase();
      var collectionType;
      if (rawCollType && COLLECTION_TYPES[rawCollType]) {
        collectionType = rawCollType;
      } else if (safeText_(obj.BillID)) {
        collectionType = 'WATER_BILL';
      } else {
        collectionType = 'OTHER';
      }

      if (cashier) cashiersSet[cashier] = true;

      rows.push({
        time:           timeStr,
        receiptNo:      safeText_(obj.ReceiptNo),
        saleID:         safeText_(obj.SaleID),
        customer:       safeText_(obj.Customer),
        accountNo:      safeText_(obj.AccountNo),
        billingMonth:   normalizeBillingMonth_(obj.BillingMonth),
        billID:         safeText_(obj.BillID),
        amountPaid:     amountPaid,
        changeAmount:   changeAmt,
        netApplied:     Math.round((amountPaid - changeAmt) * 100) / 100,
        advances:       advances,
        paymentMethod:  normMethod,
        cashier:        cashier,
        remarks:        safeText_(obj.Remarks),
        collectionType: collectionType,
        collectionLabel: COLLECTION_TYPES[collectionType] || collectionType,
        itemDescription: safeText_(obj.ItemDescription),
        quantity:        quantity,
        unitPrice:       unitPrice,
        grossAmount:     grossAmount,
        discountAmount:  discountAmount,
        netAmount:       netAmount,
        paymentPlan:     safeText_(obj.PaymentPlan),
        applicationId:   safeText_(obj.ApplicationID),
        // Per-category split (priority-split breakdown written by handleSaveWebSale).
        // Used by the daily-summary / transactions cards so a single water-bill
        // payment shows up split across Water, Arrears, Surcharge, Installment
        // buckets — not all dumped under one heading.
        arrearsCovered:    arrearsCovered,
        surchargesCovered: surchargesCovered,
        latePenaltyCovered: latePenaltyCovered,
        installmentAmount: installmentAmount,
        waterAmount:       waterAmount,
        payablesAmount:    payablesAmount,
        payablesBreakdown: payablesBreakdown
      });
    }

    // Latest first — cashiers expect the most recent transaction at the top.
    rows.sort(function(a, b) { return b.time.localeCompare(a.time); });

    var summary   = buildEmptySummary_();
    var breakdown = buildEmptyBreakdown_();
    summary.paymentCount = rows.length;

    for (var j = 0; j < rows.length; j++) {
      var r = rows[j];
      // netApplied = cashReceived − changeAmount (the actual revenue collected)
      var collected = r.netApplied;
      summary.totalCollected += collected;
      summary.totalChange    += r.changeAmount;
      summary.netApplied     += r.netApplied;
      summary.totalAdvances  += r.advances;
      summary.totalDiscounts += r.discountAmount;

      var meth = r.paymentMethod;
      if      (meth === 'Cash')          summary.cash         += collected;
      else if (meth === 'GCash')         summary.gcash        += collected;
      else if (meth === 'Bank Transfer') summary.bankTransfer += collected;
      else if (meth === 'Check')         summary.check        += collected;
      else                               summary.others       += collected;

      var ct = r.collectionType;

      // ── Priority-split rule for WATER_BILL rows ─────────────────────────
      // A water-bill payment can cover several destinations in one receipt:
      //   • pure water (current + arrears + surcharge on the bill)
      //   • this month's installment share — split across the underlying
      //     payable types (Installation Fee, Pipe Hose, …) via the bill's
      //     InstallmentBreakdown
      //   • explicit "Other Payables" the cashier checked alongside the bill
      //
      // The Sale row's PayablesBreakdown column carries the exact per-bucket
      // amounts (built by computePaymentSplit_). When present, we credit
      // each bucket from that breakdown so totals never double-count and
      // every peso lands under its real category — Installation/Pipe Hose
      // installments do NOT get lumped under a generic "Installment" bucket.
      //
      // Fallback (legacy rows with no breakdown text): use the per-category
      // tag columns with the pure-water = waterAmount − installment − arrears
      // − surcharge formula so installment doesn't double-count with water.
      if (ct === 'WATER_BILL') {
        var parsed = parseSalesPayablesBreakdown_(r.payablesBreakdown);
        if (parsed.hasAny) {
          breakdown.waterBill        += parsed.current;
          breakdown.arrears          += parsed.arrears;
          breakdown.surcharge        += parsed.surcharge;
          breakdown.latePenalty      += parsed.latePenalty;
          breakdown.installationFee  += parsed.installationFee;
          breakdown.pipeHose         += parsed.pipeHose;
          breakdown.advancePayment   += parsed.advance;
          breakdown.other            += parsed.other;
        } else {
          var pureWater = Math.max(Math.round(
            ((r.waterAmount || collected) - r.arrearsCovered - r.surchargesCovered - r.installmentAmount - r.latePenaltyCovered) * 100
          ) / 100, 0);
          breakdown.waterBill   += pureWater;
          breakdown.arrears     += r.arrearsCovered;
          breakdown.surcharge   += r.surchargesCovered;
          breakdown.latePenalty += r.latePenaltyCovered;
          breakdown.installment += r.installmentAmount;
          // Without a breakdown we can't split PayablesAmount across types,
          // so it lands under "other" rather than silently disappearing.
          var leftover = Math.max(Math.round(
            (collected - pureWater - r.arrearsCovered - r.surchargesCovered - r.installmentAmount - r.latePenaltyCovered) * 100
          ) / 100, 0);
          if (leftover > 0.009) breakdown.other += leftover;
        }
      }
      else if (ct === 'INSTALLATION_FEE')    breakdown.installationFee += collected;
      else if (ct === 'PIPE_HOSE')           breakdown.pipeHose        += collected;
      else if (ct === 'SURCHARGE')           breakdown.surcharge       += collected;
      else if (ct === 'LATE_PENALTY')        breakdown.latePenalty     += collected;
      else if (ct === 'ARREARS')             breakdown.arrears         += collected;
      else if (ct === 'INSTALLMENT')         breakdown.installment     += collected;
      else if (ct === 'ADVANCE_PAYMENT')     breakdown.advancePayment  += collected;
      else if (ct === 'DISCOUNT_ADJUSTMENT') breakdown.discountAdjust  += r.discountAmount;
      else                                   breakdown.other           += collected;
    }

    var sKeys = ['totalCollected','totalChange','netApplied','totalAdvances','totalDiscounts','cash','gcash','bankTransfer','check','others'];
    for (var si = 0; si < sKeys.length; si++) {
      summary[sKeys[si]] = Math.round((summary[sKeys[si]] || 0) * 100) / 100;
    }
    var bKeys = ['waterBill','installationFee','pipeHose','surcharge','latePenalty','arrears','installment','advancePayment','discountAdjust','other'];
    for (var bi = 0; bi < bKeys.length; bi++) {
      breakdown[bKeys[bi]] = Math.round((breakdown[bKeys[bi]] || 0) * 100) / 100;
    }

    var cashiers = Object.keys(cashiersSet).sort();
    return jsonResponse({ ok: true, date: dateParam, summary: summary, rows: rows, cashiers: cashiers, collectionBreakdown: breakdown });

  } catch (ex) {
    return jsonResponse({ ok: false, error: 'getdailysalessummary: ' + ex.message });
  }
}

function handleGetMonthlySalesSummary(params) {
  var monthParam = (params.month || '').toString().trim();
  if (!monthParam) {
    monthParam = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');
  }

  try {
    var sheet = getWebSalesSheet();
    var data  = sheet.getDataRange().getValues();
    if (data.length <= 1) {
      return jsonResponse({ ok: true, month: monthParam, summary: buildEmptySummary_(), rows: [], cashiers: [], collectionBreakdown: buildEmptyBreakdown_() });
    }

    var headers     = data[0];
    var rows        = [];
    var cashiersSet = {};

    for (var i = 1; i < data.length; i++) {
      var row = data[i];
      var hasData = false;
      for (var k = 0; k < row.length; k++) {
        if (row[k] !== '' && row[k] !== null && row[k] !== undefined) { hasData = true; break; }
      }
      if (!hasData) continue;

      var obj     = rowToObject(headers, row);
      var rowDate = toDateYMD_(obj.PaymentDate || obj.Timestamp || '');
      if (!rowDate || rowDate.substring(0, 7) !== monthParam) continue;

      var payDateVal = obj.PaymentDate || obj.Timestamp;
      var timeStr = '';
      if (payDateVal) {
        if (Object.prototype.toString.call(payDateVal) === '[object Date]' && !isNaN(payDateVal.getTime())) {
          timeStr = Utilities.formatDate(payDateVal, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
        } else {
          var parsedDate = new Date(String(payDateVal).trim());
          if (!isNaN(parsedDate.getTime())) {
            timeStr = Utilities.formatDate(parsedDate, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
          }
        }
      }

      var amountPaid     = parseNumberSafe(obj.AmountPaid)      || 0;
      var changeAmt      = parseNumberSafe(obj.ChangeAmount)     || 0;
      var advances       = parseNumberSafe(obj.Advances)         || 0;
      var discountAmount = parseNumberSafe(obj.DiscountAmount)   || 0;
      var grossAmount    = parseNumberSafe(obj.GrossAmount)      || 0;
      var netAmount      = parseNumberSafe(obj.NetAmount)        || 0;
      var quantity       = parseNumberSafe(obj.Quantity)         || 0;
      var unitPrice      = parseNumberSafe(obj.UnitPrice)        || 0;
      var arrearsCovered    = parseNumberSafe(obj.ArrearsCovered    || obj.arrearsCovered)    || 0;
      var surchargesCovered = parseNumberSafe(obj.SurchargesCovered || obj.surchargesCovered) || 0;
      var latePenaltyCovered = parseNumberSafe(obj.LatePenaltyCovered || obj.latePenaltyCovered) || 0;
      var installmentAmount = parseNumberSafe(obj.InstallmentAmount || obj.installmentAmount) || 0;
      var waterAmount       = parseNumberSafe(obj.WaterAmount       || obj.waterAmount)       || 0;
      var payablesAmount    = parseNumberSafe(obj.PayablesAmount    || obj.payablesAmount)    || 0;
      var payablesBreakdown = safeText_(obj.PayablesBreakdown || obj.payablesBreakdown || '');
      var normMethod     = normalizePaymentMethod_(obj.PaymentMethod || '');
      var cashier        = safeText_(obj.CashierID);

      var rawCollType = safeText_(obj.CollectionType).toUpperCase();
      var collectionType;
      if (rawCollType && COLLECTION_TYPES[rawCollType]) {
        collectionType = rawCollType;
      } else if (safeText_(obj.BillID)) {
        collectionType = 'WATER_BILL';
      } else {
        collectionType = 'OTHER';
      }

      if (cashier) cashiersSet[cashier] = true;

      rows.push({
        time:           timeStr,
        receiptNo:      safeText_(obj.ReceiptNo),
        saleID:         safeText_(obj.SaleID),
        customer:       safeText_(obj.Customer),
        accountNo:      safeText_(obj.AccountNo),
        billingMonth:   normalizeBillingMonth_(obj.BillingMonth),
        billID:         safeText_(obj.BillID),
        amountPaid:     amountPaid,
        changeAmount:   changeAmt,
        netApplied:     Math.round((amountPaid - changeAmt) * 100) / 100,
        advances:       advances,
        paymentMethod:  normMethod,
        cashier:        cashier,
        remarks:        safeText_(obj.Remarks),
        collectionType: collectionType,
        collectionLabel: COLLECTION_TYPES[collectionType] || collectionType,
        itemDescription: safeText_(obj.ItemDescription),
        quantity:        quantity,
        unitPrice:       unitPrice,
        grossAmount:     grossAmount,
        discountAmount:  discountAmount,
        netAmount:       netAmount,
        paymentPlan:     safeText_(obj.PaymentPlan),
        applicationId:   safeText_(obj.ApplicationID),
        arrearsCovered:    arrearsCovered,
        surchargesCovered: surchargesCovered,
        latePenaltyCovered: latePenaltyCovered,
        installmentAmount: installmentAmount,
        waterAmount:       waterAmount,
        payablesAmount:    payablesAmount,
        payablesBreakdown: payablesBreakdown
      });
    }

    rows.sort(function(a, b) { return b.time.localeCompare(a.time); });

    var summary   = buildEmptySummary_();
    var breakdown = buildEmptyBreakdown_();
    summary.paymentCount = rows.length;

    for (var j = 0; j < rows.length; j++) {
      var r = rows[j];
      var collected = r.netApplied;
      summary.totalCollected += collected;
      summary.totalChange    += r.changeAmount;
      summary.netApplied     += r.netApplied;
      summary.totalAdvances  += r.advances;
      summary.totalDiscounts += r.discountAmount;

      var meth = r.paymentMethod;
      if      (meth === 'Cash')          summary.cash         += collected;
      else if (meth === 'GCash')         summary.gcash        += collected;
      else if (meth === 'Bank Transfer') summary.bankTransfer += collected;
      else if (meth === 'Check')         summary.check        += collected;
      else                               summary.others       += collected;

      var ct = r.collectionType;
      if (ct === 'WATER_BILL') {
        var parsed = parseSalesPayablesBreakdown_(r.payablesBreakdown);
        if (parsed.hasAny) {
          breakdown.waterBill        += parsed.current;
          breakdown.arrears          += parsed.arrears;
          breakdown.surcharge        += parsed.surcharge;
          breakdown.latePenalty      += parsed.latePenalty;
          breakdown.installationFee  += parsed.installationFee;
          breakdown.pipeHose         += parsed.pipeHose;
          breakdown.advancePayment   += parsed.advance;
          breakdown.other            += parsed.other;
        } else {
          var pureWater = Math.max(Math.round(
            ((r.waterAmount || collected) - r.arrearsCovered - r.surchargesCovered - r.installmentAmount - r.latePenaltyCovered) * 100
          ) / 100, 0);
          breakdown.waterBill   += pureWater;
          breakdown.arrears     += r.arrearsCovered;
          breakdown.surcharge   += r.surchargesCovered;
          breakdown.latePenalty += r.latePenaltyCovered;
          breakdown.installment += r.installmentAmount;
          var leftover = Math.max(Math.round(
            (collected - pureWater - r.arrearsCovered - r.surchargesCovered - r.installmentAmount - r.latePenaltyCovered) * 100
          ) / 100, 0);
          if (leftover > 0.009) breakdown.other += leftover;
        }
      }
      else if (ct === 'INSTALLATION_FEE')    breakdown.installationFee += collected;
      else if (ct === 'PIPE_HOSE')           breakdown.pipeHose        += collected;
      else if (ct === 'SURCHARGE')           breakdown.surcharge       += collected;
      else if (ct === 'LATE_PENALTY')        breakdown.latePenalty     += collected;
      else if (ct === 'ARREARS')             breakdown.arrears         += collected;
      else if (ct === 'INSTALLMENT')         breakdown.installment     += collected;
      else if (ct === 'ADVANCE_PAYMENT')     breakdown.advancePayment  += collected;
      else if (ct === 'DISCOUNT_ADJUSTMENT') breakdown.discountAdjust  += r.discountAmount;
      else                                   breakdown.other           += collected;
    }

    var sKeys = ['totalCollected','totalChange','netApplied','totalAdvances','totalDiscounts','cash','gcash','bankTransfer','check','others'];
    for (var si = 0; si < sKeys.length; si++) {
      summary[sKeys[si]] = Math.round((summary[sKeys[si]] || 0) * 100) / 100;
    }
    var bKeys = ['waterBill','installationFee','pipeHose','surcharge','latePenalty','arrears','installment','advancePayment','discountAdjust','other'];
    for (var bi = 0; bi < bKeys.length; bi++) {
      breakdown[bKeys[bi]] = Math.round((breakdown[bKeys[bi]] || 0) * 100) / 100;
    }

    var cashiers = Object.keys(cashiersSet).sort();
    return jsonResponse({ ok: true, month: monthParam, summary: summary, rows: rows, cashiers: cashiers, collectionBreakdown: breakdown });

  } catch (ex) {
    return jsonResponse({ ok: false, error: 'getmonthlysalessummary: ' + ex.message });
  }
}

function buildEmptyBreakdown_() {
  return {
    waterBill:       0,
    installationFee: 0,
    pipeHose:        0,
    surcharge:       0,
    latePenalty:     0,
    arrears:         0,
    installment:     0,
    advancePayment:  0,
    discountAdjust:  0,
    other:           0
  };
}

// Parses the PayablesBreakdown text written by computePaymentSplit_ on
// each WATER_BILL sale row. Returns per-bucket amounts so the daily-summary
// handler can credit each peso to its real destination instead of dumping
// the whole row under "Water Collections" or "Installment Collected".
//
// Recognized segments (";"-separated):
//   Surcharge:N.NN, Arrears:N.NN, Current:N.NN, Advance:N.NN
//   Installment[<TYPE>]:N.NN  — per-payable installment share
//   InstallmentBill:N.NN      — legacy fallback when breakdown wasn't built
//   <TYPE>:N.NN               — explicit "Other Payables" allocation
//
// hasAny=false means the row has no breakdown text (legacy / different
// save path); caller falls back to the tag-column math.
function parseSalesPayablesBreakdown_(text) {
  var out = {
    current: 0, arrears: 0, surcharge: 0, advance: 0,
    installationFee: 0, pipeHose: 0, other: 0,
    latePenalty: 0,
    hasAny: false
  };
  if (!text) return out;
  var s = String(text).trim();
  if (!s) return out;

  var segments = s.split(/\s*;\s*/);
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i].trim();
    if (!seg) continue;

    // Installment[<TYPE>]:N.NN  →  attribute to the underlying payable type.
    var mIns = seg.match(/^Installment\[([A-Z_]+)\]\s*:\s*([\-0-9.]+)$/);
    if (mIns) {
      var insType = mIns[1].toUpperCase();
      var insAmt  = parseFloat(mIns[2]) || 0;
      if (insType === 'INSTALLATION_FEE')   out.installationFee += insAmt;
      else if (insType === 'PIPE_HOSE')     out.pipeHose        += insAmt;
      else if (insType === 'SURCHARGE')     out.surcharge       += insAmt;
      else                                   out.other           += insAmt;
      out.hasAny = true;
      continue;
    }

    // Plain "Key:N.NN" — match label first so it doesn't collide with a
    // PayableType that happens to share a name.
    var m = seg.match(/^([A-Za-z_]+)\s*:\s*([\-0-9.]+)$/);
    if (!m) continue;
    var key = m[1];
    var amt = parseFloat(m[2]) || 0;

    switch (key) {
      case 'Surcharge':       out.surcharge += amt;        out.hasAny = true; break;
      case 'LatePenalty':     out.latePenalty += amt;      out.hasAny = true; break;
      case 'Arrears':         out.arrears   += amt;        out.hasAny = true; break;
      case 'Current':         out.current   += amt;        out.hasAny = true; break;
      case 'Advance':         out.advance   += amt;        out.hasAny = true; break;
      case 'InstallmentBill': out.other     += amt;        out.hasAny = true; break;
      case 'INSTALLATION_FEE': out.installationFee += amt; out.hasAny = true; break;
      case 'PIPE_HOSE':        out.pipeHose        += amt; out.hasAny = true; break;
      case 'SURCHARGE':        out.surcharge       += amt; out.hasAny = true; break;
      case 'LATE_PENALTY':     out.latePenalty     += amt; out.hasAny = true; break;
      case 'ARREARS':          out.arrears         += amt; out.hasAny = true; break;
      case 'ADVANCE_PAYMENT':  out.advance         += amt; out.hasAny = true; break;
      case 'OTHER':            out.other           += amt; out.hasAny = true; break;
      default: /* unknown label — ignore */ break;
    }
  }
  return out;
}

// Ensures new collection columns exist in Sales sheet; appends any that are missing.
// Non-destructive — never removes or reorders existing columns.
function ensureSalesHeaders() {
  var sheet   = getWebSalesSheet();
  var lastCol = sheet.getLastColumn();
  var existing = lastCol > 0
    ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h || '').trim(); })
    : [];
  var added = [];
  NEW_SALES_COLUMNS.forEach(function(col) {
    if (existing.indexOf(col) < 0) {
      lastCol++;
      sheet.getRange(1, lastCol).setValue(col);
      existing.push(col);
      added.push(col);
    }
  });
  return { added: added, headers: existing };
}

function handleSaveMiscCollection(body) {
  var collectionType = String(body.collectionType || body.CollectionType || '').trim().toUpperCase();
  if (!collectionType || !COLLECTION_TYPES[collectionType]) {
    return webSalesOut({ ok: false, error: 'Invalid CollectionType. Allowed: ' + Object.keys(COLLECTION_TYPES).join(', ') });
  }

  var customer = String(body.customer || body.Customer || body.applicantName || '').trim();
  if (!customer) return webSalesOut({ ok: false, error: 'Customer/Applicant name is required.' });

  var amountPaid = parseAmount(body.amountPaid !== undefined ? body.amountPaid : body.AmountPaid);
  if (amountPaid === null || amountPaid <= 0) {
    return webSalesOut({ ok: false, error: 'AmountPaid must be greater than 0.' });
  }

  var netAmount = parseAmount(body.netAmount !== undefined ? body.netAmount : body.NetAmount);
  if (netAmount === null) netAmount = amountPaid;

  var grossAmount    = parseAmount(body.grossAmount    !== undefined ? body.grossAmount    : body.GrossAmount);
  if (grossAmount === null) grossAmount = netAmount;

  var discountAmount = parseAmount(body.discountAmount !== undefined ? body.discountAmount : body.DiscountAmount) || 0;
  var quantity       = parseAmount(body.quantity  || body.Quantity)  || 1;
  var unitPrice      = parseAmount(body.unitPrice || body.UnitPrice) || grossAmount;
  var changeAmount   = Math.max(0, Math.round((amountPaid - netAmount) * 100) / 100);

  var paymentPlan = String(body.paymentPlan || body.PaymentPlan || 'NONE').trim().toUpperCase();
  if (PAYMENT_PLANS.indexOf(paymentPlan) < 0) paymentPlan = 'NONE';

  // INSTALLMENT plan — capture term + per-month minimum so the customer record knows
  // how much is expected each month.
  var termMonths = parseAmount(body.termMonths || body.TermMonths) || 0;
  var monthlyDue = parseAmount(body.monthlyDue || body.MonthlyDue);
  if (paymentPlan === 'INSTALLMENT') {
    if ([3, 6, 12].indexOf(Number(termMonths)) === -1) {
      return webSalesOut({ ok: false, error: 'Installment term must be 3, 6, or 12 months.' });
    }
    monthlyDue = Math.round((remaining / termMonths) * 100) / 100;
  } else {
    termMonths = 0;
    monthlyDue = null;
  }

  var paymentMethod = String(body.paymentMethod || body.PaymentMethod || 'CASH').trim().toUpperCase();
  var cashierId     = String(body.cashierId || body.CashierID || '').trim();
  if (!cashierId) return webSalesOut({ ok: false, error: 'CashierID is required.' });

  var accountNo      = String(body.accountNo      || body.AccountNo      || '').trim();
  var address        = String(body.address        || body.Address        || '').trim();
  var meterNo        = String(body.meterNo        || body.MeterNo        || '').trim();
  var deviceId       = String(body.deviceId       || body.DeviceID       || 'WEB-PORTAL').trim();
  var remarks        = String(body.remarks        || body.Remarks        || '').trim();
  var itemDescription= String(body.itemDescription|| body.ItemDescription|| COLLECTION_TYPES[collectionType] || '').trim();

  var applicationId = String(body.applicationId || body.ApplicationID || '').trim();
  if (!applicationId && (collectionType === 'INSTALLATION_FEE' || collectionType === 'PIPE_HOSE')) {
    var now0 = new Date();
    applicationId = 'APP-' + Utilities.formatDate(now0, Session.getScriptTimeZone(), 'yyyyMMdd') +
                   '-' + String(Math.floor(Math.random() * 9000 + 1000));
  }

  // Duplicate protection: block identical submission within 60 seconds
  var salesSheet = getWebSalesSheet();
  try {
    var dupMsg = checkMiscDuplicate_(salesSheet, collectionType, customer, applicationId, amountPaid, cashierId);
    if (dupMsg) return webSalesOut({ ok: false, duplicate: true, error: dupMsg });
  } catch (ex) { /* non-critical */ }

  ensureSalesHeaders();

  var headers = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0]
                          .map(function(h) { return String(h || '').trim(); });

  var now2       = new Date();
  var saleId     = generateSaleID(now2);
  var receiptNo  = generateReceiptNo(salesSheet);
  var paymentDate= Utilities.formatDate(now2, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');

  var rowData = {
    'SaleID':          saleId,
    'ReceiptNo':       receiptNo,
    'BillID':          '',
    'BillingMonth':    '',
    'AccountNo':       accountNo,
    'Customer':        customer,
    'Address':         address,
    'MeterNo':         meterNo,
    'AmountPaid':      amountPaid,
    'ArrearsCovered':  0,
    'SurchargesCovered': 0,
    'InstallmentAmount': 0,
    'Advances':        0,
    'ChangeAmount':    changeAmount,
    'PaymentMethod':   paymentMethod,
    'CashierID':       cashierId,
    'DeviceID':        deviceId,
    'PaymentDate':     paymentDate,
    'Remarks':         remarks,
    'CollectionType':  collectionType,
    'ItemDescription': itemDescription,
    'Quantity':        quantity,
    'UnitPrice':       unitPrice,
    'GrossAmount':     grossAmount,
    'DiscountAmount':  discountAmount,
    'NetAmount':       netAmount,
    'PaymentPlan':     paymentPlan,
    'ApplicationID':   applicationId
  };

  var rowToAppend = headers.map(function(h) {
    return rowData.hasOwnProperty(h) ? rowData[h] : '';
  });
  salesSheet.appendRow(rowToAppend);

  // Write segregated collection item for reporting (non-fatal)
  try {
    var ciUnit     = collectionType === 'PIPE_HOSE' ? 'meter' : 'unit';
    var ciCategory = collectionType === 'INSTALLATION_FEE'      ? 'Installation Collection'
                   : collectionType === 'PIPE_HOSE'             ? 'Pipe Hose Collection'
                   : collectionType === 'SURCHARGE'             ? 'Surcharge Collection'
                   : collectionType === 'ARREARS'               ? 'Arrears Collection'
                   : collectionType === 'INSTALLMENT'           ? 'Installment Collection'
                   : collectionType === 'ADVANCE_PAYMENT'       ? 'Advance Payment'
                   : collectionType === 'DISCOUNT_ADJUSTMENT'   ? 'Discount'
                   : 'Other Fees';
    writeCollectionItem_(
      saleId, receiptNo, collectionType, itemDescription,
      applicationId, accountNo, customer,
      quantity, ciUnit,
      unitPrice, grossAmount, discountAmount, netAmount, amountPaid,
      ciCategory, remarks, paymentDate, cashierId
    );
  } catch (ciEx) {
    Logger.log("CollectionItems write skipped: " + ciEx.toString());
  }

  var remaining = Math.max(0, Math.round((netAmount - amountPaid) * 100) / 100);

  // Track this as a continuing payable when there's still a balance OR
  // when the cashier picked an installment plan (so the term is recorded
  // even if the customer paid in full today).
  var needsPayableRow = (remaining > 0 || paymentPlan === 'INSTALLMENT')
                     && accountNo
                     && collectionType !== 'ADVANCE_PAYMENT'
                     && collectionType !== 'DISCOUNT_ADJUSTMENT';
  if (needsPayableRow) {
    try {
      writeCustomerPayable_(
        applicationId, accountNo, customer, address,
        collectionType, itemDescription, netAmount, amountPaid,
        paymentPlan, null, remarks,
        {
          meterNo:        meterNo,
          itemDescription: itemDescription,
          qty:            quantity,
          unit:           collectionType === 'PIPE_HOSE' ? 'meter' : 'unit',
          rate:           unitPrice,
          grossAmount:    grossAmount,
          discountAmount: discountAmount,
          netAmount:      netAmount,
          dueDate:        String(body.dueDate || body.DueDate || ''),
          termMonths:     termMonths,
          monthlyDue:     monthlyDue
        }
      );
    } catch (cpEx) {
      Logger.log("CustomerPayables write skipped: " + cpEx.toString());
    }
  }
  return webSalesOut({
    ok:                  true,
    success:             true,
    message:             'Collection saved',
    receiptNo:           receiptNo,
    saleId:              saleId,
    collectionType:      collectionType,
    collectionTypeLabel: COLLECTION_TYPES[collectionType] || collectionType,
    customer:            customer,
    itemDescription:     itemDescription,
    applicationId:       applicationId,
    grossAmount:         grossAmount,
    discountAmount:      discountAmount,
    netAmount:           netAmount,
    amountPaid:          amountPaid,
    changeAmount:        changeAmount,
    remainingBalance:    remaining,
    paymentMethod:       paymentMethod,
    paymentPlan:         paymentPlan,
    cashierId:           cashierId,
    paymentDate:         paymentDate
  });
}

// Returns a duplicate-warning string if the same submission was seen within 60 seconds, else null.
function checkMiscDuplicate_(sheet, collectionType, customer, applicationId, amountPaid, cashierId) {
  if (sheet.getLastRow() <= 1) return null;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
                     .map(function(h) { return String(h || '').trim(); });

  var colIdx    = findHeaderIndex(headers, ['CollectionType']);
  var custIdx   = findHeaderIndex(headers, ['Customer']);
  var appIdx    = findHeaderIndex(headers, ['ApplicationID']);
  var amtIdx    = findHeaderIndex(headers, ['AmountPaid']);
  var cashierIdx= findHeaderIndex(headers, ['CashierID']);
  var dateIdx   = findHeaderIndex(headers, ['PaymentDate']);
  if (colIdx < 0 || dateIdx < 0) return null;

  var cutoff  = new Date().getTime() - 60000;
  var lastRow = sheet.getLastRow();
  var startRow= Math.max(2, lastRow - 50);
  var data    = sheet.getRange(startRow, 1, lastRow - startRow + 1, sheet.getLastColumn()).getValues();

  for (var i = data.length - 1; i >= 0; i--) {
    var r       = data[i];
    var rowTime = toTime_(r[dateIdx]);
    if (rowTime > 0 && rowTime < cutoff) break;

    var rowType    = String(r[colIdx]    || '').trim().toUpperCase();
    var rowCust    = custIdx    >= 0 ? String(r[custIdx]    || '').trim().toLowerCase() : '';
    var rowApp     = appIdx     >= 0 ? String(r[appIdx]     || '').trim() : '';
    var rowAmt     = amtIdx     >= 0 ? (parseAmount(r[amtIdx]) || 0) : 0;
    var rowCashier = cashierIdx >= 0 ? String(r[cashierIdx] || '').trim().toLowerCase() : '';

    if (rowType === collectionType &&
        rowCust === customer.toLowerCase() &&
        rowAmt  === amountPaid &&
        rowCashier === cashierId.toLowerCase() &&
        (!applicationId || rowApp === applicationId)) {
      return 'Duplicate: a similar payment was already recorded within the last minute.';
    }
  }
  return null;
}

function calculateSurcharge(arrears, dueDate, surchargeWaived) {
  if ((surchargeWaived || "").toString().trim().toUpperCase() === "YES") return 0;
  if (!dueDate) return 0;
  try {
    var due = new Date(dueDate.toString().trim());
    if (isNaN(due.getTime())) return 0;
    if (new Date() > due) return parseFloat((parseNumberSafe(arrears) * 0.10).toFixed(2));
  } catch (e) {}
  return 0;
}

// ============================================================
// findHeaderIndex / toCanonical / parseAmount (NEW helpers)
// Used by handleSearchBilling, handleGetBillingById, handleSaveWebSale,
// and generateReceiptNo.
// ============================================================

// Returns the column index of the first alias that matches any header.
// Comparison is case-insensitive and ignores spaces/punctuation (toCanonical).
function findHeaderIndex(headers, aliases) {
  for (var a = 0; a < aliases.length; a++) {
    var alias = toCanonical(aliases[a]);
    for (var col = 0; col < headers.length; col++) {
      if (toCanonical(headers[col]) === alias) return col;
    }
  }
  return -1;
}

// Lowercase, strip non-alphanumeric. Enables "Bill ID" === "BillID" etc.
function toCanonical(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Strict numeric parse. Returns null for blank/invalid (unlike parseNumberSafe which returns 0).
function parseAmount(value) {
  var cleaned = String(value === null || value === undefined ? "" : value).replace(/[^0-9.\-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === "." || cleaned === "-.") return null;
  var numeric = Number(cleaned);
  if (!isFinite(numeric)) return null;
  return Math.round(numeric * 100) / 100;
}

// ============================================================
// COLLECTION ITEMS — segregated collection tracking
// ============================================================

function getCollectionItemsSheet_() {
  var ss = WEB_SALES_SPREADSHEET_ID
    ? SpreadsheetApp.openById(WEB_SALES_SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME_COLLECTION_ITEMS);
}

function getDailyCashSummarySheet_() {
  var ss = WEB_SALES_SPREADSHEET_ID
    ? SpreadsheetApp.openById(WEB_SALES_SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME_DAILY_CASH_SUMMARY);
}

// Appends one row to CollectionItems. Skips gracefully if sheet is missing.
function writeCollectionItem_(
    saleId, receiptNo, collectionType, description,
    referenceId, accountNo, customer, qty, unit, rate,
    grossAmount, discountAmount, netAmount, amountPaid,
    category, remarks, paymentDate, cashierId) {

  var sheet = getCollectionItemsSheet_();
  if (!sheet) return; // sheet not created yet — skip silently

  // Ensure PaymentDate and CashierID columns exist (non-destructive).
  try {
    var lastCol  = sheet.getLastColumn();
    if (lastCol > 0) {
      var existing = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
                         .map(function(h) { return String(h || "").trim(); });
      NEW_COLLECTION_ITEM_COLUMNS.forEach(function(col) {
        if (existing.indexOf(col) < 0) {
          lastCol++;
          sheet.getRange(1, lastCol).setValue(col);
          existing.push(col);
        }
      });
    }
  } catch (_) { /* non-fatal */ }

  var itemId = "CI-" +
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyyMMddHHmmss") +
    "-" + String(Math.floor(Math.random() * 9000 + 1000));

  var headers = sheet.getLastColumn() > 0
    ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
           .map(function(h) { return String(h || "").trim(); })
    : COLLECTION_ITEM_HEADERS;

  var rowData = {
    "ItemID":         itemId,
    "SaleID":         saleId         || "",
    "ReceiptNo":      receiptNo      || "",
    "CollectionType": collectionType || "",
    "Description":    description    || "",
    "ReferenceID":    referenceId    || "",
    "AccountNo":      accountNo      || "",
    "Customer":       customer       || "",
    "Qty":            qty            || 1,
    "Unit":           unit           || "",
    "Rate":           rate           || 0,
    "GrossAmount":    grossAmount    || 0,
    "DiscountAmount": discountAmount || 0,
    "NetAmount":      netAmount      || 0,
    "AmountPaid":     amountPaid     || 0,
    "Category":       category       || "",
    "Remarks":        remarks        || "",
    "PaymentDate":    paymentDate    || "",
    "CashierID":      cashierId      || ""
  };

  sheet.appendRow(headers.map(function(h) { return rowData.hasOwnProperty(h) ? rowData[h] : ""; }));
}

// ============================================================
// DAILY CASH SUMMARY — calculate and persist end-of-day totals
// ============================================================

// Builds a daily cash summary by joining Sales (for date/cashier/method) with
// CollectionItems (for type breakdown). Falls back to Sales-only if CollectionItems
// sheet is absent or empty (handles legacy data gracefully).
//
// cutoffDateTime: optional Date object. When provided, only transactions with
// PaymentDate ≤ cutoffDateTime are included (supports end-of-day close).
function calculateDailyCashSummary_(dateStr, cashierFilter, cutoffDateTime) {
  var result = {
    waterCollection:         0,
    installationCollection:  0,
    pipeHoseCollection:      0,
    surchargeCollection:     0,
    otherFees:               0,
    discountsGiven:          0,
    totalCash:               0,
    totalNonCash:            0,
    grandTotal:              0,
    transactionCount:        0
  };

  // Normalise the cutoff to a UTC timestamp for reliable comparisons
  var cutoffMs = (cutoffDateTime instanceof Date && !isNaN(cutoffDateTime.getTime()))
    ? cutoffDateTime.getTime()
    : null;

  // Helper: parse a cell value (Date object or string) into ms-since-epoch.
  // Returns null when the value cannot be parsed.
  function toMs_(val) {
    if (!val) return null;
    if (Object.prototype.toString.call(val) === '[object Date]') {
      return isNaN(val.getTime()) ? null : val.getTime();
    }
    var d = new Date(String(val).trim());
    return isNaN(d.getTime()) ? null : d.getTime();
  }

  // Step 1 — build SaleID → PaymentMethod from Sales filtered by date + cashier + cutoff
  var salesSheet     = getWebSalesSheet();
  var saleIdToMethod = {};
  if (salesSheet && salesSheet.getLastRow() > 1) {
    var sd      = salesSheet.getDataRange().getValues();
    var sh      = sd[0].map(function(h) { return String(h || "").trim(); });
    var siIdx   = findHeaderIndex(sh, ["SaleID"]);
    var mIdx    = findHeaderIndex(sh, ["PaymentMethod"]);
    var dIdx    = findHeaderIndex(sh, ["PaymentDate"]);
    var cIdx    = findHeaderIndex(sh, ["CashierID"]);

    for (var i = 1; i < sd.length; i++) {
      var payRaw  = dIdx >= 0 ? sd[i][dIdx] : "";
      var sDate   = toDateYMD_(payRaw);
      if (sDate !== dateStr) continue;

      // Cutoff filter: skip transactions that occurred after the cutoff moment
      if (cutoffMs !== null) {
        var txMs = toMs_(payRaw);
        if (txMs !== null && txMs > cutoffMs) continue;
      }

      if (cashierFilter && cIdx >= 0 &&
          String(sd[i][cIdx] || "").trim().toLowerCase() !== cashierFilter.toLowerCase()) continue;
      var sid = siIdx >= 0 ? String(sd[i][siIdx] || "").trim() : "";
      var sm  = mIdx  >= 0 ? String(sd[i][mIdx]  || "CASH").trim().toUpperCase() : "CASH";
      if (sid) saleIdToMethod[sid] = sm;
    }
  }

  result.transactionCount = Object.keys(saleIdToMethod).length;

  // Step 2 — aggregate from CollectionItems using the SaleID filter
  var ciSheet = getCollectionItemsSheet_();
  if (!ciSheet || ciSheet.getLastRow() <= 1) {
    // Fallback: aggregate from Sales CollectionType column directly (legacy rows)
    if (salesSheet && salesSheet.getLastRow() > 1) {
      var sd2  = salesSheet.getDataRange().getValues();
      var sh2  = sd2[0].map(function(h) { return String(h || "").trim(); });
      var si2  = findHeaderIndex(sh2, ["SaleID"]);
      var am2  = findHeaderIndex(sh2, ["AmountPaid"]);
      var me2  = findHeaderIndex(sh2, ["PaymentMethod"]);
      var ct2  = findHeaderIndex(sh2, ["CollectionType"]);
      for (var j = 1; j < sd2.length; j++) {
        var sid2 = si2 >= 0 ? String(sd2[j][si2] || "").trim() : "";
        if (!saleIdToMethod.hasOwnProperty(sid2)) continue;
        var amt2    = am2 >= 0 ? (parseAmount(sd2[j][am2]) || 0) : 0;
        var method2 = me2 >= 0 ? String(sd2[j][me2] || "CASH").trim().toUpperCase() : "CASH";
        var type2   = ct2 >= 0 ? String(sd2[j][ct2] || "").trim().toUpperCase() : "";
        if (!type2) type2 = "WATER_BILL"; // legacy row without CollectionType
        switch (type2) {
          case "INSTALLATION_FEE": result.installationCollection += amt2; break;
          case "PIPE_HOSE":        result.pipeHoseCollection     += amt2; break;
          case "SURCHARGE":        result.surchargeCollection     += amt2; break;
          default:                 result.waterCollection        += amt2;
        }
        if (method2 === "CASH") result.totalCash    += amt2;
        else                    result.totalNonCash += amt2;
      }
    }
    result.grandTotal = Math.round((result.totalCash + result.totalNonCash) * 100) / 100;
    return result;
  }

  var ci      = ciSheet.getDataRange().getValues();
  var cih     = ci[0].map(function(h) { return String(h || "").trim(); });
  var ciSiIdx = findHeaderIndex(cih, ["SaleID"]);
  var ciTIdx  = findHeaderIndex(cih, ["CollectionType"]);
  var ciAIdx  = findHeaderIndex(cih, ["AmountPaid"]);
  var ciDIdx  = findHeaderIndex(cih, ["DiscountAmount"]);

  for (var k = 1; k < ci.length; k++) {
    var ciSid  = ciSiIdx >= 0 ? String(ci[k][ciSiIdx] || "").trim() : "";
    if (!saleIdToMethod.hasOwnProperty(ciSid)) continue;

    var ciType = ciTIdx >= 0 ? String(ci[k][ciTIdx] || "").trim().toUpperCase() : "OTHER";
    var ciAmt  = ciAIdx >= 0 ? (parseAmount(ci[k][ciAIdx]) || 0) : 0;
    var ciDisc = ciDIdx >= 0 ? (parseAmount(ci[k][ciDIdx]) || 0) : 0;

    switch (ciType) {
      case "WATER_BILL":        result.waterCollection        += ciAmt; break;
      case "INSTALLATION_FEE":  result.installationCollection += ciAmt; break;
      case "PIPE_HOSE":         result.pipeHoseCollection     += ciAmt; break;
      case "SURCHARGE":         result.surchargeCollection    += ciAmt; break;
      default:                  result.otherFees              += ciAmt;
    }
    result.discountsGiven += ciDisc;

    var method = saleIdToMethod[ciSid] || "CASH";
    if (method === "CASH") result.totalCash    += ciAmt;
    else                   result.totalNonCash += ciAmt;
  }

  result.grandTotal = Math.round((result.totalCash + result.totalNonCash) * 100) / 100;

  // Round all currency fields
  var keys = Object.keys(result);
  for (var m = 0; m < keys.length; m++) {
    if (typeof result[keys[m]] === "number" && keys[m] !== "transactionCount") {
      result[keys[m]] = Math.round(result[keys[m]] * 100) / 100;
    }
  }
  return result;
}

function handleGetDailyCashSummary(params) {
  try {
    var dateParam    = String(params.date      || params.Date      || "").trim();
    var cashierParam = String(params.cashierId || params.CashierID || "").trim();
    if (!dateParam) {
      dateParam = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
    }
    var summary = calculateDailyCashSummary_(dateParam, cashierParam);
    return jsonResponse({ ok: true, date: dateParam, cashierId: cashierParam, summary: summary });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "getdailycashsummary: " + ex.message });
  }
}

// ============================================================
// DAILY CLOSE — shared upsert core used by both manual and auto-close
// ============================================================

// Low-level helper: calculate + upsert one DailyCashSummary row.
// cutoffDateTime : Date object (used for filtering transactions)
// cutoffStr      : "HH:mm:ss" string written to the sheet
// Returns a plain object { ok, summaryId, isUpdate, summary, ... }
function saveSummaryRow_(summaryDate, cashierId, cutoffDateTime, cutoffStr, openingCash, preparedBy) {
  var calc  = calculateDailyCashSummary_(summaryDate, cashierId, cutoffDateTime);
  var sheet = getDailyCashSummarySheet_();
  if (!sheet) throw new Error("DailyCashSummary sheet not found. Please create it first.");

  var headers = sheet.getLastColumn() > 0
    ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
           .map(function(h) { return String(h || "").trim(); })
    : DAILY_CASH_SUMMARY_HEADERS;

  // Upsert: find existing row for same date + cashier
  var existingRowNum    = -1;
  var existingSummaryId = "";
  if (sheet.getLastRow() > 1) {
    var allData = sheet.getDataRange().getValues();
    var hdrs    = allData[0].map(function(h) { return String(h || "").trim(); });
    var dIdx    = findHeaderIndex(hdrs, ["SummaryDate"]);
    var caIdx   = findHeaderIndex(hdrs, ["CashierID"]);
    var sidIdx  = findHeaderIndex(hdrs, ["SummaryID"]);
    for (var i = 1; i < allData.length; i++) {
      var rDate = dIdx  >= 0 ? String(allData[i][dIdx]  || "").trim() : "";
      var rCash = caIdx >= 0 ? String(allData[i][caIdx] || "").trim() : "";
      if (rDate === summaryDate && rCash.toLowerCase() === cashierId.toLowerCase()) {
        existingRowNum    = i + 1;
        existingSummaryId = sidIdx >= 0 ? String(allData[i][sidIdx] || "") : "";
        break;
      }
    }
  }

  var summaryId = existingSummaryId ||
    ("DCS-" + summaryDate.replace(/-/g, "") + "-" +
     cashierId.replace(/[^a-zA-Z0-9]/g, "").substring(0, 8).toUpperCase());

  var rowData = {
    "SummaryID":              summaryId,
    "SummaryDate":            summaryDate,
    "CutoffTime":             cutoffStr,
    "CashierID":              cashierId,
    "OpeningCash":            openingCash || 0,
    "WaterCollection":        calc.waterCollection,
    "InstallationCollection": calc.installationCollection,
    "PipeHoseCollection":     calc.pipeHoseCollection,
    "SurchargeCollection":    calc.surchargeCollection,
    "OtherFees":              calc.otherFees,
    "DiscountsGiven":         calc.discountsGiven,
    "TotalCash":              calc.totalCash,
    "TotalNonCash":           calc.totalNonCash,
    "GrandTotal":             calc.grandTotal,
    "TransactionCount":       calc.transactionCount,
    "PreparedBy":             preparedBy || cashierId
  };

  var rowArr = headers.map(function(h) { return rowData.hasOwnProperty(h) ? rowData[h] : ""; });

  if (existingRowNum > 0) {
    sheet.getRange(existingRowNum, 1, 1, rowArr.length).setValues([rowArr]);
  } else {
    sheet.appendRow(rowArr);
  }

  return {
    ok:          true,
    summaryId:   summaryId,
    summaryDate: summaryDate,
    cutoffTime:  cutoffStr,
    cashierId:   cashierId,
    isUpdate:    existingRowNum > 0,
    summary:     calc
  };
}

// Returns true if a DailyCashSummary row already exists for this date + cashier.
function hasDailySummaryRow_(dateStr, cashierId) {
  var sheet = getDailyCashSummarySheet_();
  if (!sheet || sheet.getLastRow() <= 1) return false;
  var data  = sheet.getDataRange().getValues();
  var hdrs  = data[0].map(function(h) { return String(h || "").trim(); });
  var dIdx  = findHeaderIndex(hdrs, ["SummaryDate"]);
  var cIdx  = findHeaderIndex(hdrs, ["CashierID"]);
  for (var i = 1; i < data.length; i++) {
    var rD = dIdx >= 0 ? String(data[i][dIdx] || "").trim() : "";
    var rC = cIdx >= 0 ? String(data[i][cIdx] || "").trim() : "";
    if (rD === dateStr && rC.toLowerCase() === cashierId.toLowerCase()) return true;
  }
  return false;
}

// Returns the unique set of CashierIDs that have Sales rows on dateStr.
function getDistinctCashiersForDate_(dateStr) {
  var seen   = {};
  var sheet  = getWebSalesSheet();
  if (!sheet || sheet.getLastRow() <= 1) return [];
  var data   = sheet.getDataRange().getValues();
  var hdrs   = data[0].map(function(h) { return String(h || "").trim(); });
  var dIdx   = findHeaderIndex(hdrs, ["PaymentDate"]);
  var cIdx   = findHeaderIndex(hdrs, ["CashierID"]);
  for (var i = 1; i < data.length; i++) {
    if (toDateYMD_(dIdx >= 0 ? data[i][dIdx] : "") !== dateStr) continue;
    var c = cIdx >= 0 ? String(data[i][cIdx] || "").trim() : "";
    if (c) seen[c] = true;
  }
  return Object.keys(seen).sort();
}

// ── Manual Close Day (POST: savedailycashsummary) ─────────────────

// The cutoff time is auto-captured server-side the instant the request arrives.
// The cashier does not need to supply it.
function handleSaveDailyCashSummary(body) {
  try {
    var summaryDate = String(body.summaryDate || body.SummaryDate || "").trim();
    var cashierId   = String(body.cashierId   || body.CashierID   || "").trim();
    var openingCash = parseAmount(body.openingCash !== undefined ? body.openingCash : body.OpeningCash) || 0;
    var preparedBy  = String(body.preparedBy  || body.PreparedBy  || cashierId).trim();

    if (!summaryDate) return jsonResponse({ ok: false, error: "summaryDate is required." });
    if (!cashierId)   return jsonResponse({ ok: false, error: "cashierId is required." });

    var cutoffDateTime = new Date();
    var cutoffStr      = Utilities.formatDate(cutoffDateTime, Session.getScriptTimeZone(), "HH:mm:ss");

    var row = saveSummaryRow_(summaryDate, cashierId, cutoffDateTime, cutoffStr, openingCash, preparedBy);

    return jsonResponse({
      ok:          true,
      success:     true,
      message:     row.isUpdate ? "Daily summary updated" : "Daily summary saved",
      summaryId:   row.summaryId,
      summaryDate: row.summaryDate,
      cutoffTime:  row.cutoffTime,
      cashierId:   row.cashierId,
      openingCash: openingCash,
      summary:     row.summary
    });

  } catch (ex) {
    return jsonResponse({ ok: false, error: "saveDailyCashSummary: " + ex.message });
  }
}

// ============================================================
// AUTO-CLOSE — midnight time-based trigger
// ============================================================

var AUTO_CLOSE_HANDLER_ = "autoCloseDayAtMidnight";

// Called automatically by the time-based trigger at 12:00 AM.
// Closes the PREVIOUS calendar day (the day that just ended).
// Skips any cashier already manually closed for that day.
// Saves one row per cashier who had transactions; saves a SYSTEM row if none.
function autoCloseDayAtMidnight() {
  var tz  = Session.getScriptTimeZone();
  var now = new Date();

  // "Yesterday" — the day being sealed
  var prev = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  var dateStr   = Utilities.formatDate(prev, tz, "yyyy-MM-dd");
  var cutoffStr = "23:59:59";

  // Cutoff = 23:59:59 local time of that day
  var cutoffDateTime = new Date(
    prev.getFullYear(), prev.getMonth(), prev.getDate(), 23, 59, 59, 0
  );

  Logger.log("[autoCloseDayAtMidnight] Sealing " + dateStr + " cutoff=" + cutoffStr);

  var cashiers = getDistinctCashiersForDate_(dateStr);
  var results  = [];

  if (cashiers.length === 0) {
    // No transactions — record a zero-sum audit row so we know the day was processed
    try {
      var row = saveSummaryRow_(dateStr, "SYSTEM", cutoffDateTime, cutoffStr, 0, "AUTO-MIDNIGHT");
      Logger.log("[autoCloseDayAtMidnight] No transactions on " + dateStr + ". Saved SYSTEM row: " + row.summaryId);
      results.push({ cashier: "SYSTEM", saved: true, summaryId: row.summaryId, grandTotal: 0 });
    } catch (ex) {
      Logger.log("[autoCloseDayAtMidnight] Error saving SYSTEM row: " + ex.message);
      results.push({ cashier: "SYSTEM", saved: false, error: ex.message });
    }
    return results;
  }

  for (var i = 0; i < cashiers.length; i++) {
    var cashier = cashiers[i];
    if (hasDailySummaryRow_(dateStr, cashier)) {
      // Cashier already closed manually — do not overwrite
      Logger.log("[autoCloseDayAtMidnight] " + cashier + " already closed manually. Skipping.");
      results.push({ cashier: cashier, skipped: true, reason: "already_closed_manually" });
      continue;
    }
    try {
      var saved = saveSummaryRow_(dateStr, cashier, cutoffDateTime, cutoffStr, 0, "AUTO-MIDNIGHT");
      Logger.log("[autoCloseDayAtMidnight] Saved for " + cashier + " — " + saved.summaryId +
                 " grandTotal=" + saved.summary.grandTotal);
      results.push({ cashier: cashier, saved: true, summaryId: saved.summaryId,
                     grandTotal: saved.summary.grandTotal, txCount: saved.summary.transactionCount });
    } catch (ex) {
      Logger.log("[autoCloseDayAtMidnight] Error for " + cashier + ": " + ex.message);
      results.push({ cashier: cashier, saved: false, error: ex.message });
    }
  }

  return results;
}

// ── Trigger management ────────────────────────────────────────

// Creates the daily midnight trigger if one does not already exist.
// Idempotent — safe to call multiple times.
function setupAutoCloseTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === AUTO_CLOSE_HANDLER_) {
      return { ok: true, message: "Auto-close trigger is already active.", alreadyExisted: true };
    }
  }
  ScriptApp.newTrigger(AUTO_CLOSE_HANDLER_)
    .timeBased()
    .everyDays(1)
    .atHour(0)
    .create();
  return { ok: true, message: "Auto-close trigger created. Will run daily at midnight.", alreadyExisted: false };
}

// Removes all triggers registered to autoCloseDayAtMidnight.
function removeAutoCloseTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed  = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === AUTO_CLOSE_HANDLER_) {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  return { ok: true,
           message: removed > 0 ? removed + " trigger(s) removed." : "No auto-close trigger found.",
           removedCount: removed };
}

// Returns the current trigger status without modifying anything.
function getAutoCloseTriggerStatus_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === AUTO_CLOSE_HANDLER_) {
      return { active: true, triggerId: triggers[i].getUniqueId() };
    }
  }
  return { active: false };
}

// ── HTTP handlers for trigger management ─────────────────────

function handleSetupAutoCloseTrigger() {
  try {
    return jsonResponse(setupAutoCloseTrigger());
  } catch (ex) {
    return jsonResponse({ ok: false, error: "setupAutoCloseTrigger: " + ex.message });
  }
}

function handleRemoveAutoCloseTrigger() {
  try {
    return jsonResponse(removeAutoCloseTrigger());
  } catch (ex) {
    return jsonResponse({ ok: false, error: "removeAutoCloseTrigger: " + ex.message });
  }
}

function handleGetAutoCloseTriggerStatus() {
  try {
    return jsonResponse({ ok: true, trigger: getAutoCloseTriggerStatus_() });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "getTriggerStatus: " + ex.message });
  }
}

// ============================================================
// CUSTOMER PAYABLES
// ============================================================

function getCustomerPayablesSheet_() {
  var ss = WEB_SALES_SPREADSHEET_ID
    ? SpreadsheetApp.openById(WEB_SALES_SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName(SHEET_NAME_CUSTOMER_PAYABLES) || null;
}

function generatePayableID_(date) {
  var d = date || new Date();
  var ts = Utilities.formatDate(d, Session.getScriptTimeZone(), "yyyyMMddHHmmss");
  var rand = Math.floor(Math.random() * 9000) + 1000;
  return "CP-" + ts + "-" + rand;
}

// opts: { meterNo, itemDescription, qty, unit, rate, grossAmount, discountAmount, netAmount, dueDate, source }
function writeCustomerPayable_(applicationId, accountNo, customer, address, payableType, description, originalAmount, amountPaid, paymentPlan, status, remarks, opts) {
  var sheet = getCustomerPayablesSheet_();
  if (!sheet) return;

  // Auto-create header row if sheet is empty
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(CUSTOMER_PAYABLES_HEADERS);
  }
  ensureCustomerPayablesHeaders_();

  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
                     .map(function(h) { return String(h || "").trim(); });

  var o          = opts || {};
  var grossAmt   = parseAmount(o.grossAmount !== undefined ? o.grossAmount : originalAmount) || 0;
  var discAmt    = parseAmount(o.discountAmount) || 0;
  var netAmt     = parseAmount(o.netAmount !== undefined ? o.netAmount : (grossAmt - discAmt)) || grossAmt;
  var paidAmt    = parseAmount(amountPaid) || 0;
  var balance    = Math.max(netAmt - paidAmt, 0);

  var payableStatus = status || (balance <= 0.009 ? PAYABLE_STATUS_PAID : (paidAmt > 0 ? PAYABLE_STATUS_PARTIAL : PAYABLE_STATUS_UNPAID));

  // INSTALLMENT plan: store term + computed minimum monthly due.
  // For other plans, leave these blank.
  var plan       = String(paymentPlan || "FULL").trim().toUpperCase();
  var termMonths = parseAmount(o.termMonths) || 0;
  var monthlyDue = parseAmount(o.monthlyDue);
  if (plan === "INSTALLMENT") {
    if ([3, 6, 12].indexOf(Number(termMonths)) === -1) {
      throw new Error("Installment term must be 3, 6, or 12 months.");
    }
    monthlyDue = Math.round((balance / termMonths) * 100) / 100;
  } else {
    termMonths = "";
    monthlyDue = "";
  }

  var now = new Date();
  var rowData = {
    "PayableID":       generatePayableID_(now),
    "ApplicationID":   applicationId  || "",
    "AccountNo":       accountNo      || "",
    "Customer":        customer       || "",
    "Address":         address        || "",
    "MeterNo":         o.meterNo      || "",
    "PayableType":     payableType    || "OTHER",
    "Description":     description    || "",
    "ItemDescription": o.itemDescription || description || "",
    "Qty":             parseAmount(o.qty)  || 1,
    "Unit":            o.unit         || "unit",
    "Rate":            parseAmount(o.rate) || grossAmt,
    "GrossAmount":     grossAmt,
    "DiscountAmount":  discAmt,
    "NetAmount":       netAmt,
    "AmountPaid":      paidAmt,
    "Balance":         balance,
    "PaymentPlan":     plan,
    "Status":          payableStatus,
    "Source":          o.source       || "WEB-PORTAL",
    "CreatedDate":     Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd"),
    "DueDate":         o.dueDate      || "",
    "LastPaymentDate": paidAmt > 0 ? Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd") : "",
    "Remarks":         remarks        || "",
    "TermMonths":      termMonths,
    "MonthlyDue":      monthlyDue
  };

  var rowArr = headers.map(function(h) { return rowData.hasOwnProperty(h) ? rowData[h] : ""; });
  sheet.appendRow(rowArr);
}

// Append any missing columns to CustomerPayables (non-destructive). Mirrors ensureSalesHeaders.
function ensureCustomerPayablesHeaders_() {
  var sheet = getCustomerPayablesSheet_();
  if (!sheet) return { added: [], headers: [] };
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(CUSTOMER_PAYABLES_HEADERS);
    return { added: CUSTOMER_PAYABLES_HEADERS.slice(), headers: CUSTOMER_PAYABLES_HEADERS.slice() };
  }
  var lastCol  = sheet.getLastColumn();
  var existing = lastCol > 0
    ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h || "").trim(); })
    : [];
  var added = [];
  NEW_CUSTOMER_PAYABLES_COLUMNS.forEach(function(col) {
    if (existing.indexOf(col) < 0) {
      lastCol++;
      sheet.getRange(1, lastCol).setValue(col);
      existing.push(col);
      added.push(col);
    }
  });
  return { added: added, headers: existing };
}

// ============================================================
// PRIORITY-ORDER PAYMENT — splits one cash payment across
//   surcharge -> water (current + arrears + installment-on-bill)
//   -> other payables (oldest CustomerPayables first)
// One Sales row records the split; multiple sheets are updated.
// ============================================================

// Reads the selected Billing row + all prior Sales rows + CustomerPayables
// rows for the account, then returns a fully-resolved allocation plan.
// Pure function — does NOT write to any sheet.
function computePaymentSplit_(accountNo, billId, cashReceived, excessTreatment, selectedPayableIds) {
  // selectedPayableIds semantics:
  //   • undefined          → legacy caller (mobile). Use historical behavior:
  //                          excessTreatment governs waterfall to all open payables.
  //   • array (any length) → explicit cashier contract from the web checklist.
  //                          Pay ONLY the listed PayableIDs (in CreatedDate
  //                          order). Unchecked items NEVER receive money this
  //                          transaction, even on overpayment — true excess
  //                          becomes change or advance per excessTreatment.
  var selectedSet = {};
  var hasSelection = false;          // any checked items provided
  var hasExplicitContract = false;   // the field was sent (even if empty)
  if (Array.isArray(selectedPayableIds)) {
    hasExplicitContract = true;
    for (var si = 0; si < selectedPayableIds.length; si++) {
      var sid = String(selectedPayableIds[si] || "").trim();
      if (sid) { selectedSet[sid] = true; hasSelection = true; }
    }
  }
  excessTreatment = String(excessTreatment || "APPLY_OBLIGATIONS").trim().toUpperCase();
  if (["CHANGE", "ADVANCE_PAYMENT", "APPLY_OBLIGATIONS"].indexOf(excessTreatment) === -1) {
    excessTreatment = "APPLY_OBLIGATIONS";
  }
  var split = {
    cashReceived:     cashReceived,
    excessTreatment:  excessTreatment,
    latePenaltyAmount: 0,  // applied to bill.LatePenalty (locked-in past-due fee)
    surchargeAmount:  0,   // applied to bill.Surcharges (unpaid portion)
    arrearsAmount:    0,   // applied to bill.Arrears    (unpaid portion)
    currentAmount:    0,   // applied to bill.CurrentAmount (unpaid portion)
    installmentBill:  0,   // applied to bill.Installment column on bill
    waterTotal:       0,   // = latePenalty + surcharge + arrears + current + installmentBill
    payablesTotal:    0,   // = sum of payablesAllocations[i].amount
    advanceAmount:    0,
    payablesAllocations: [], // [{ payableId, payableType, description, applied, balanceBefore, balanceAfter }]
    // Pro-rata share of installmentBill that flows back into matching
    // CustomerPayables rows so their Balance/AmountPaid track the schedule.
    installmentAllocations: [], // [{ rowNumber, payableId, payableType, label, applied }]
    changeAmount:     0,
    unallocated:      0,
    billBalanceBefore: 0,
    billBalanceAfter:  0,
    billRowIndex:     -1,
    billRowSnapshot:  null,
    breakdownText:    ""
  };

  var cashLeft = Math.max(parseAmount(cashReceived) || 0, 0);

  // ── Locate the bill row ───────────────────────────────────────
  var billingSheet = getBillingSheet();
  var bData = billingSheet.getDataRange().getValues();
  if (bData.length > 1) {
    var bH = bData[0].map(function(h){ return String(h || "").trim(); });
    var iBillId    = findHeaderIndex(bH, ["BillID", "Bill ID"]);
    var iAcct      = findHeaderIndex(bH, ["AccountNo", "Account No", "Account"]);
    var iSurch     = findHeaderIndex(bH, ["Surcharges"]);
    var iArrears   = findHeaderIndex(bH, ["Arrears"]);
    var iCurrent   = findHeaderIndex(bH, ["CurrentAmount", "Current Amount"]);
    var iInstall   = findHeaderIndex(bH, ["Installment", "InstallmentAmount"]);
    var iTotal     = findHeaderIndex(bH, ["TotalAmountDue", "Total Amount Due"]);
    var iPaid      = findHeaderIndex(bH, ["AmountPaid", "Amount Paid"]);
    var iBalance   = findHeaderIndex(bH, ["Balance"]);
    var iStatus    = findHeaderIndex(bH, ["PaymentStatus", "Payment Status"]);
    var iBreakdown = findHeaderIndex(bH, ["InstallmentBreakdown"]);
    var iLatePen   = findHeaderIndex(bH, ["LatePenalty"]);
    var iLatePenWaived = findHeaderIndex(bH, ["LatePenaltyWaived"]);

    for (var i = 1; i < bData.length; i++) {
      var row = bData[i];
      var rowBillId = iBillId >= 0 ? String(row[iBillId] || "").trim() : "";
      if (rowBillId && toCanonical(rowBillId) === toCanonical(billId)) {
        split.billRowIndex = i + 1;
        split.billRowSnapshot = {
          rowNumber:      i + 1,
          billId:         rowBillId,
          accountNo:      iAcct    >= 0 ? String(row[iAcct]   || "").trim() : "",
          surcharges:     iSurch   >= 0 ? (parseAmount(row[iSurch])   || 0) : 0,
          arrears:        iArrears >= 0 ? (parseAmount(row[iArrears]) || 0) : 0,
          currentAmount:  iCurrent >= 0 ? (parseAmount(row[iCurrent]) || 0) : 0,
          installment:    iInstall >= 0 ? (parseAmount(row[iInstall]) || 0) : 0,
          totalAmountDue: iTotal   >= 0 ? (parseAmount(row[iTotal])   || 0) : 0,
          amountPaid:     iPaid    >= 0 ? (parseAmount(row[iPaid])    || 0) : 0,
          balance:        iBalance >= 0 ? (parseAmount(row[iBalance]) || 0) : 0,
          status:         iStatus  >= 0 ? String(row[iStatus] || "").trim().toUpperCase() : "",
          installmentBreakdownJson: iBreakdown >= 0 ? String(row[iBreakdown] || "").trim() : "",
          // Locked-in late-payment penalty (set by applyLatePenaltyIfNeeded_
          // BEFORE this split is computed, so it's already part of Balance).
          latePenalty:    iLatePen >= 0 ? (parseAmount(row[iLatePen])  || 0) : 0,
          latePenaltyWaived: iLatePenWaived >= 0 ? String(row[iLatePenWaived] || "").trim().toUpperCase() === "YES" : false
        };
        break;
      }
    }
  }

  // ── If we have a bill, compute the cumulative covered amounts from prior Sales rows ─
  var latePenaltyUnpaid = 0, surchargeUnpaid = 0, arrearsUnpaid = 0, currentUnpaid = 0, installUnpaid = 0;
  if (split.billRowSnapshot) {
    var snap = split.billRowSnapshot;
    split.billBalanceBefore = snap.balance > 0
      ? snap.balance
      : Math.max(snap.totalAmountDue - snap.amountPaid, 0);

    // Sum prior covered-per-category for THIS BillID
    var priorLate = 0, priorSurch = 0, priorArrears = 0, priorCurrent = 0, priorInstall = 0;
    try {
      var sSheet = getWebSalesSheet();
      var sData  = sSheet.getDataRange().getValues();
      if (sData.length > 1) {
        var sH = sData[0].map(function(h){ return String(h || "").trim(); });
        var iSBillId  = findHeaderIndex(sH, ["BillID", "Bill ID"]);
        var iSSurch   = findHeaderIndex(sH, ["SurchargesCovered"]);
        var iSArrears = findHeaderIndex(sH, ["ArrearsCovered"]);
        var iSInstall = findHeaderIndex(sH, ["InstallmentAmount"]);
        var iSWater   = findHeaderIndex(sH, ["WaterAmount"]);
        var iSLate    = findHeaderIndex(sH, ["LatePenaltyCovered"]);
        for (var s = 1; s < sData.length; s++) {
          var sBillId = iSBillId >= 0 ? String(sData[s][iSBillId] || "").trim() : "";
          if (!sBillId || toCanonical(sBillId) !== toCanonical(billId)) continue;
          priorLate    += iSLate    >= 0 ? (parseAmount(sData[s][iSLate])    || 0) : 0;
          priorSurch   += iSSurch   >= 0 ? (parseAmount(sData[s][iSSurch])   || 0) : 0;
          priorArrears += iSArrears >= 0 ? (parseAmount(sData[s][iSArrears]) || 0) : 0;
          priorInstall += iSInstall >= 0 ? (parseAmount(sData[s][iSInstall]) || 0) : 0;
          // "Current" portion is whatever in WaterAmount wasn't tagged elsewhere.
          if (iSWater >= 0) {
            var prevWater  = parseAmount(sData[s][iSWater]) || 0;
            var taggedPart = (iSSurch   >= 0 ? (parseAmount(sData[s][iSSurch])   || 0) : 0)
                           + (iSArrears >= 0 ? (parseAmount(sData[s][iSArrears]) || 0) : 0)
                           + (iSInstall >= 0 ? (parseAmount(sData[s][iSInstall]) || 0) : 0)
                           + (iSLate    >= 0 ? (parseAmount(sData[s][iSLate])    || 0) : 0);
            priorCurrent += Math.max(prevWater - taggedPart, 0);
          }
        }
      }
    } catch (_e) { /* legacy sheets may not have these columns yet */ }

    latePenaltyUnpaid = Math.max((snap.latePenalty || 0) - priorLate, 0);
    surchargeUnpaid   = Math.max(snap.surcharges    - priorSurch,   0);
    arrearsUnpaid     = Math.max(snap.arrears       - priorArrears, 0);
    currentUnpaid     = Math.max(snap.currentAmount - priorCurrent, 0);
    installUnpaid     = Math.max(snap.installment   - priorInstall, 0);

    // Cap to total bill balance to avoid over-allocation when columns drift
    var sumCats = latePenaltyUnpaid + surchargeUnpaid + arrearsUnpaid + currentUnpaid + installUnpaid;
    if (sumCats > split.billBalanceBefore && split.billBalanceBefore > 0) {
      // Scale down proportionally (rare drift case)
      var scale = split.billBalanceBefore / sumCats;
      latePenaltyUnpaid = Math.round(latePenaltyUnpaid * scale * 100) / 100;
      surchargeUnpaid   = Math.round(surchargeUnpaid   * scale * 100) / 100;
      arrearsUnpaid     = Math.round(arrearsUnpaid     * scale * 100) / 100;
      currentUnpaid     = Math.round(currentUnpaid     * scale * 100) / 100;
      installUnpaid     = Math.round(installUnpaid     * scale * 100) / 100;
    } else if (sumCats === 0 && split.billBalanceBefore > 0) {
      // No per-category data — dump everything into "current"
      currentUnpaid = split.billBalanceBefore;
    }
  }

  // ── Apply cash in strict priority: latePenalty -> surcharge -> arrears -> current -> installmentBill ─
  // Late-payment penalty goes first so partial late payments retire the
  // newest obligation; matches the "AMOUNT AFTER DUE DATE" precedence the
  // customer sees on the SOA receipt.
  var apply = function(remaining, capacity) {
    var a = Math.min(remaining, capacity);
    a = Math.max(Math.round(a * 100) / 100, 0);
    return a;
  };

  split.latePenaltyAmount = apply(cashLeft, latePenaltyUnpaid); cashLeft -= split.latePenaltyAmount;
  split.surchargeAmount   = apply(cashLeft, surchargeUnpaid);   cashLeft -= split.surchargeAmount;
  split.arrearsAmount     = apply(cashLeft, arrearsUnpaid);     cashLeft -= split.arrearsAmount;
  split.currentAmount     = apply(cashLeft, currentUnpaid);     cashLeft -= split.currentAmount;
  split.installmentBill   = apply(cashLeft, installUnpaid);     cashLeft -= split.installmentBill;

  split.waterTotal = Math.round((split.latePenaltyAmount + split.surchargeAmount + split.arrearsAmount + split.currentAmount + split.installmentBill) * 100) / 100;
  split.billBalanceAfter = Math.max(Math.round((split.billBalanceBefore - split.waterTotal) * 100) / 100, 0);

  // ── Map installmentBill back to the underlying CustomerPayables rows ─
  // The bill stored its per-payable amortization at creation time. When the
  // bill's Installment portion is paid, the matching CustomerPayables rows
  // must be decremented by the same amount (pro-rata if partial).
  if (split.installmentBill > 0.009 && split.billRowSnapshot && split.billRowSnapshot.installmentBreakdownJson) {
    var rawBreakdown = split.billRowSnapshot.installmentBreakdownJson;
    var breakdown = null;
    try { breakdown = JSON.parse(rawBreakdown); } catch (e) { breakdown = null; }
    if (breakdown && breakdown.length) {
      var expectedTotal = 0;
      for (var bi = 0; bi < breakdown.length; bi++) {
        expectedTotal += parseAmount(breakdown[bi].monthlyDue) || 0;
      }
      if (expectedTotal > 0.009) {
        var sharePaid = Math.min(split.installmentBill / expectedTotal, 1);
        // Locate CustomerPayables row numbers by PayableID so we can decrement.
        var cpRowByPid = {};
        try {
          var cpSheetA = getCustomerPayablesSheet_();
          if (cpSheetA && cpSheetA.getLastRow() >= 2) {
            var cpHA = cpSheetA.getRange(1, 1, 1, cpSheetA.getLastColumn()).getValues()[0]
                                .map(function(h){ return String(h || "").trim(); });
            var iCPIdA = findHeaderIndex(cpHA, ["PayableID"]);
            if (iCPIdA >= 0) {
              var cpAll = cpSheetA.getDataRange().getValues();
              for (var cc = 1; cc < cpAll.length; cc++) {
                var pid = String(cpAll[cc][iCPIdA] || "").trim();
                if (pid) cpRowByPid[pid] = cc + 1;
              }
            }
          }
        } catch (cpErrA) {
          Logger.log("installmentAllocations cp lookup error: " + cpErrA.message);
        }

        var remaining = split.installmentBill;
        for (var bj = 0; bj < breakdown.length; bj++) {
          var b = breakdown[bj];
          var monthlyDue = parseAmount(b.monthlyDue) || 0;
          if (monthlyDue <= 0) continue;
          var applied = (bj === breakdown.length - 1)
            ? Math.max(remaining, 0)
            : Math.round(monthlyDue * sharePaid * 100) / 100;
          if (applied > remaining) applied = remaining;
          applied = Math.round(applied * 100) / 100;
          if (applied <= 0) continue;
          var pidA = String(b.payableId || "").trim();
          split.installmentAllocations.push({
            rowNumber:    pidA && cpRowByPid[pidA] ? cpRowByPid[pidA] : -1,
            payableId:    pidA,
            payableType:  String(b.payableType || "OTHER").trim().toUpperCase(),
            label:        String(b.label || b.description || "Installment").trim(),
            applied:      applied
          });
          remaining = Math.round((remaining - applied) * 100) / 100;
        }
      }
    }
  }

  // Map of PayableID → amount already covered by this transaction's
  // installmentBill share. Subtract this from each payable's raw Balance
  // before allocating explicit/legacy cash, otherwise the same peso gets
  // billed twice (once via the bill's Installment line, once via the
  // payable's Balance) and AmountPaid drifts above NetAmount.
  var installmentAppliedByPid = {};
  for (var iaPid = 0; iaPid < split.installmentAllocations.length; iaPid++) {
    var iaA = split.installmentAllocations[iaPid];
    if (!iaA || !iaA.payableId) continue;
    installmentAppliedByPid[iaA.payableId] = Math.round(
      ((installmentAppliedByPid[iaA.payableId] || 0) + (iaA.applied || 0)) * 100
    ) / 100;
  }

  // ── Explicit contract: pay CHECKED payables first (oldest first) ─
  // When the cashier sent SelectedPayableIds, those are the contract: pay
  // them before honoring change/advance. Unchecked items are never touched
  // here — even on overpayment, the cashier explicitly excluded them.
  if (cashLeft > 0 && accountNo && hasExplicitContract && hasSelection) {
    try {
      var cpSheetX = getCustomerPayablesSheet_();
      if (cpSheetX && cpSheetX.getLastRow() >= 2) {
        var cpDataX = cpSheetX.getDataRange().getValues();
        var cpHX    = cpDataX[0].map(function(h){ return String(h || "").trim(); });
        var iXId    = findHeaderIndex(cpHX, ["PayableID"]);
        var iXAcct  = findHeaderIndex(cpHX, ["AccountNo"]);
        var iXType  = findHeaderIndex(cpHX, ["PayableType"]);
        var iXDesc  = findHeaderIndex(cpHX, ["Description"]);
        var iXNet   = findHeaderIndex(cpHX, ["NetAmount"]);
        var iXGross = findHeaderIndex(cpHX, ["GrossAmount"]);
        var iXPaid  = findHeaderIndex(cpHX, ["AmountPaid"]);
        var iXBal   = findHeaderIndex(cpHX, ["Balance"]);
        var iXStat  = findHeaderIndex(cpHX, ["Status"]);
        var iXCreat = findHeaderIndex(cpHX, ["CreatedDate"]);

        var checkedCands = [];
        for (var cx = 1; cx < cpDataX.length; cx++) {
          var rowX  = cpDataX[cx];
          var xAcc  = iXAcct >= 0 ? String(rowX[iXAcct] || "").trim() : "";
          if (xAcc.toLowerCase() !== accountNo.toLowerCase()) continue;
          var xPid  = iXId   >= 0 ? String(rowX[iXId]   || "").trim() : "";
          if (!xPid || !selectedSet[xPid]) continue;
          var xStat = iXStat >= 0 ? String(rowX[iXStat] || "").trim().toUpperCase() : "";
          if (xStat === PAYABLE_STATUS_PAID || xStat === PAYABLE_STATUS_CANCELLED || xStat === PAYABLE_STATUS_HELD) continue;
          var xNet  = iXNet  >= 0 ? (parseAmount(rowX[iXNet])   || 0)
                    : (iXGross >= 0 ? (parseAmount(rowX[iXGross]) || 0) : 0);
          var xPaid = iXPaid >= 0 ? (parseAmount(rowX[iXPaid])  || 0) : 0;
          var xBal  = iXBal  >= 0 ? parseAmount(rowX[iXBal])    : null;
          if (xBal === null || isNaN(xBal) || xBal < 0) xBal = Math.max(xNet - xPaid, 0);
          // Subtract whatever the bill's installmentBill share has already
          // earmarked for this payable, so explicit cash only covers the
          // remaining obligation. Stops AmountPaid from exceeding NetAmount.
          var xRolledOut = Math.max(
            Math.round((xBal - (installmentAppliedByPid[xPid] || 0)) * 100) / 100,
            0
          );
          if (xRolledOut <= 0.009) continue;
          checkedCands.push({
            rowNumber:    cx + 1,
            payableId:    xPid,
            payableType:  iXType >= 0 ? String(rowX[iXType] || "").trim().toUpperCase() : "OTHER",
            description:  iXDesc >= 0 ? String(rowX[iXDesc] || "").trim() : "",
            netAmount:    xNet,
            amountPaid:   xPaid,
            balance:      xRolledOut,
            createdDate:  iXCreat >= 0 ? String(rowX[iXCreat] || "").trim() : ""
          });
        }
        checkedCands.sort(function(a, b) {
          return a.createdDate.localeCompare(b.createdDate);
        });

        for (var kx = 0; kx < checkedCands.length && cashLeft > 0; kx++) {
          var candX = checkedCands[kx];
          var appliedX = Math.min(cashLeft, candX.balance);
          appliedX = Math.round(appliedX * 100) / 100;
          if (appliedX <= 0) continue;
          split.payablesAllocations.push({
            rowNumber:     candX.rowNumber,
            payableId:     candX.payableId,
            payableType:   candX.payableType,
            description:   candX.description,
            applied:       appliedX,
            balanceBefore: candX.balance,
            balanceAfter:  Math.max(Math.round((candX.balance - appliedX) * 100) / 100, 0)
          });
          split.payablesTotal += appliedX;
          cashLeft = Math.round((cashLeft - appliedX) * 100) / 100;
        }
        split.payablesTotal = Math.round(split.payablesTotal * 100) / 100;
      }
    } catch (eX) {
      Logger.log("computePaymentSplit_: explicit-contract payables error " + eX.message);
    }
  }

  // ── Now handle remaining cash via excessTreatment ──────────────
  // For the explicit-contract path, unchecked payables are NEVER touched —
  // skip the legacy APPLY_OBLIGATIONS waterfall and treat true excess as
  // change (default) or advance.
  if (hasExplicitContract && excessTreatment === "APPLY_OBLIGATIONS") {
    excessTreatment = "CHANGE";
  }

  if (cashLeft > 0 && excessTreatment === "CHANGE") {
    split.changeAmount = Math.round(cashLeft * 100) / 100;
    cashLeft = 0;
  }

  if (cashLeft > 0 && excessTreatment === "ADVANCE_PAYMENT") {
    split.advanceAmount = Math.round(cashLeft * 100) / 100;
    cashLeft = 0;
  }

  if (cashLeft > 0 && accountNo && excessTreatment === "APPLY_OBLIGATIONS") {
    try {
      var cpSheet = getCustomerPayablesSheet_();
      if (cpSheet && cpSheet.getLastRow() >= 2) {
        var cpData = cpSheet.getDataRange().getValues();
        var cpH    = cpData[0].map(function(h){ return String(h || "").trim(); });
        var iCPId    = findHeaderIndex(cpH, ["PayableID"]);
        var iCPAcct  = findHeaderIndex(cpH, ["AccountNo"]);
        var iCPType  = findHeaderIndex(cpH, ["PayableType"]);
        var iCPDesc  = findHeaderIndex(cpH, ["Description"]);
        var iCPNet   = findHeaderIndex(cpH, ["NetAmount"]);
        var iCPGross = findHeaderIndex(cpH, ["GrossAmount"]);
        var iCPPaid  = findHeaderIndex(cpH, ["AmountPaid"]);
        var iCPBal   = findHeaderIndex(cpH, ["Balance"]);
        var iCPStat  = findHeaderIndex(cpH, ["Status"]);
        var iCPCreat = findHeaderIndex(cpH, ["CreatedDate"]);

        var candidates = [];
        for (var c = 1; c < cpData.length; c++) {
          var cRow  = cpData[c];
          var cAcc  = iCPAcct >= 0 ? String(cRow[iCPAcct] || "").trim() : "";
          if (cAcc.toLowerCase() !== accountNo.toLowerCase()) continue;
          var cStat = iCPStat >= 0 ? String(cRow[iCPStat] || "").trim().toUpperCase() : "";
          if (cStat === PAYABLE_STATUS_PAID || cStat === PAYABLE_STATUS_CANCELLED || cStat === PAYABLE_STATUS_HELD) continue;
          var cNet  = iCPNet  >= 0 ? (parseAmount(cRow[iCPNet])   || 0)
                    : (iCPGross >= 0 ? (parseAmount(cRow[iCPGross]) || 0) : 0);
          var cPaid = iCPPaid >= 0 ? (parseAmount(cRow[iCPPaid])  || 0) : 0;
          var cBal  = iCPBal  >= 0 ? parseAmount(cRow[iCPBal])    : null;
          if (cBal === null || isNaN(cBal) || cBal < 0) cBal = Math.max(cNet - cPaid, 0);
          var cPid = iCPId >= 0 ? String(cRow[iCPId] || "").trim() : "";
          // Same rollout as the explicit-contract path: bill's installmentBill
          // share has already earmarked some money for this payable.
          var cRolledOut = Math.max(
            Math.round((cBal - (installmentAppliedByPid[cPid] || 0)) * 100) / 100,
            0
          );
          if (cRolledOut <= 0.009) continue;
          candidates.push({
            rowNumber:    c + 1,
            payableId:    cPid,
            payableType:  iCPType >= 0 ? String(cRow[iCPType] || "").trim().toUpperCase() : "OTHER",
            description:  iCPDesc >= 0 ? String(cRow[iCPDesc] || "").trim() : "",
            netAmount:    cNet,
            amountPaid:   cPaid,
            balance:      cRolledOut,
            createdDate:  iCPCreat >= 0 ? String(cRow[iCPCreat] || "").trim() : ""
          });
        }
        candidates.sort(function(a, b) {
          return a.createdDate.localeCompare(b.createdDate);
        });

        // Multi-target opt-in: when the cashier explicitly checked a subset,
        // pay those first (in age order), then fall through to unchecked
        // open payables only if cash still remains.
        if (hasSelection) {
          var selectedList = [];
          var unselectedList = [];
          for (var sc = 0; sc < candidates.length; sc++) {
            if (selectedSet[candidates[sc].payableId]) selectedList.push(candidates[sc]);
            else                                        unselectedList.push(candidates[sc]);
          }
          candidates = selectedList.concat(unselectedList);
        }

        for (var k = 0; k < candidates.length && cashLeft > 0; k++) {
          var cand = candidates[k];
          var applied = Math.min(cashLeft, cand.balance);
          applied = Math.round(applied * 100) / 100;
          if (applied <= 0) continue;
          split.payablesAllocations.push({
            rowNumber:     cand.rowNumber,
            payableId:     cand.payableId,
            payableType:   cand.payableType,
            description:   cand.description,
            applied:       applied,
            balanceBefore: cand.balance,
            balanceAfter:  Math.max(Math.round((cand.balance - applied) * 100) / 100, 0)
          });
          split.payablesTotal += applied;
          cashLeft -= applied;
        }
        split.payablesTotal = Math.round(split.payablesTotal * 100) / 100;
      }
    } catch (e) {
      Logger.log("computePaymentSplit_: payables read error " + e.message);
    }
  }

  // Anything still left becomes change (over-payment) or unallocated
  if (cashLeft > 0) {
    // If everything has been paid off, it's change; otherwise it's unallocated.
    var anythingLeftToPay = split.billBalanceAfter > 0.009;
    if (anythingLeftToPay) split.unallocated = Math.round(cashLeft * 100) / 100;
    else                   split.changeAmount = Math.round(cashLeft * 100) / 100;
  }

  // Build a human-readable breakdown text
  var parts = [];
  if (split.latePenaltyAmount > 0) parts.push("LatePenalty:" + split.latePenaltyAmount.toFixed(2));
  if (split.surchargeAmount > 0) parts.push("Surcharge:" + split.surchargeAmount.toFixed(2));
  if (split.arrearsAmount   > 0) parts.push("Arrears:"   + split.arrearsAmount.toFixed(2));
  if (split.currentAmount   > 0) parts.push("Current:"   + split.currentAmount.toFixed(2));
  if (split.advanceAmount   > 0) parts.push("Advance:"   + split.advanceAmount.toFixed(2));
  if (split.installmentBill > 0) {
    if (split.installmentAllocations.length) {
      for (var ia = 0; ia < split.installmentAllocations.length; ia++) {
        var iaa = split.installmentAllocations[ia];
        parts.push("Installment[" + iaa.payableType + "]:" + iaa.applied.toFixed(2));
      }
    } else {
      parts.push("InstallmentBill:" + split.installmentBill.toFixed(2));
    }
  }
  for (var p = 0; p < split.payablesAllocations.length; p++) {
    var pa = split.payablesAllocations[p];
    parts.push(pa.payableType + ":" + pa.applied.toFixed(2));
  }
  split.breakdownText = parts.join("; ");

  return split;
}

// POST { action:'previewpriorityorder', AccountNo, BillID, AmountPaid }
// Returns the same split that would be applied, without writing anything.
function handlePreviewPriorityOrder(body) {
  try {
    var accountNo = String(body.AccountNo || body.accountNo || "").trim();
    var billId    = String(body.BillID    || body.billId    || "").trim();
    var cash      = parseAmount(body.AmountPaid !== undefined ? body.AmountPaid : body.amountPaid);
    var excessTreatment = String(body.ExcessPaymentTreatment || body.excessPaymentTreatment || "APPLY_OBLIGATIONS").trim().toUpperCase();
    if (!accountNo) return jsonResponse({ ok: false, error: "AccountNo is required." });
    if (cash === null || cash <= 0) return jsonResponse({ ok: false, error: "AmountPaid must be greater than 0." });

    var selectedPayableIds = [];
    var spiRaw = body.SelectedPayableIds || body.selectedPayableIds;
    if (typeof spiRaw === "string" && spiRaw.trim()) {
      try { var parsed = JSON.parse(spiRaw); if (Array.isArray(parsed)) selectedPayableIds = parsed; } catch (_e) {}
    } else if (Array.isArray(spiRaw)) {
      selectedPayableIds = spiRaw;
    }

    // Preview: compute what the penalty WOULD be (read-only — never locks).
    // The UI can use this to render the late-fee line before the cashier
    // confirms. Real locking happens in handleProcessPriorityOrder.
    var latePenaltyPreview = previewLatePenaltyForBill_(billId);

    var split = computePaymentSplit_(accountNo, billId, cash, excessTreatment, selectedPayableIds);
    return jsonResponse({
      ok: true,
      success: true,
      split: split,
      latePenaltyPreview: latePenaltyPreview
    });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "previewpriorityorder: " + ex.message });
  }
}

/**
 * GET op=previewlatepenalty&BillID=...  →  read-only preview the cashier UI
 * uses to render the late-fee line BEFORE the payment is submitted. Never
 * writes. Open to any authenticated caller (no role gate needed).
 */
function handlePreviewLatePenalty(params) {
  try {
    var billId = String((params && (params.BillID || params.billId || params.billid)) || "").trim();
    if (!billId) return jsonResponse({ ok: false, error: "BillID is required." });
    var preview = previewLatePenaltyForBill_(billId);
    return jsonResponse({
      ok: true,
      success: true,
      BillID: billId,
      LatePenalty: preview
    });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "previewlatepenalty: " + ex.message });
  }
}

/**
 * Read-only late-penalty preview for a bill. If already locked, returns the
 * locked amount. Otherwise computes (without writing) what the penalty WOULD
 * be if cashiered today. Used by preview endpoints / cashier UI.
 */
function previewLatePenaltyForBill_(billId) {
  var out = { amount: 0, base: 0, locked: false, waived: false, applicable: false,
              dueDate: "", reason: "" };
  if (!billId) { out.reason = "no-billid"; return out; }
  try {
    var bSheet = getBillingSheet();
    var bData  = bSheet.getDataRange().getValues();
    if (bData.length <= 1) { out.reason = "no-bills"; return out; }
    var bH = bData[0].map(function(h){ return String(h || "").trim(); });
    var iBill        = findHeaderIndex(bH, ["BillID", "Bill ID"]);
    var iDueDate     = findHeaderIndex(bH, ["DueDate", "Due Date"]);
    var iCurrent     = findHeaderIndex(bH, ["CurrentAmount", "Current Amount"]);
    var iArrears     = findHeaderIndex(bH, ["Arrears"]);
    var iSurch       = findHeaderIndex(bH, ["Surcharges"]);
    var iDiscounts   = findHeaderIndex(bH, ["Discounts"]);
    var iSurchWaived = findHeaderIndex(bH, ["SurchargeWaived"]);
    var iLatePen     = findHeaderIndex(bH, ["LatePenalty"]);
    var iLateWaived  = findHeaderIndex(bH, ["LatePenaltyWaived"]);
    var iLateBase    = findHeaderIndex(bH, ["LatePenaltyBase"]);
    var iLateApplied = findHeaderIndex(bH, ["LatePenaltyAppliedAt"]);

    for (var i = 1; i < bData.length; i++) {
      var rb = iBill >= 0 ? String(bData[i][iBill] || "").trim() : "";
      if (!rb || toCanonical(rb) !== toCanonical(billId)) continue;
      var row = bData[i];
      out.dueDate = iDueDate >= 0 ? String(row[iDueDate] || "").trim() : "";

      // Already locked → return stored values verbatim, never recompute.
      var lockedAmount  = iLatePen     >= 0 ? (parseNumberSafe(row[iLatePen])  || 0) : 0;
      var lockedWaived  = iLateWaived  >= 0 ? String(row[iLateWaived]  || "").trim().toUpperCase() === "YES" : false;
      var lockedApplied = iLateApplied >= 0 ? String(row[iLateApplied] || "").trim() : "";
      if (lockedApplied || lockedWaived || lockedAmount > 0) {
        out.locked = true;
        out.waived = lockedWaived;
        out.amount = lockedAmount;
        out.base   = iLateBase >= 0 ? (parseNumberSafe(row[iLateBase]) || 0) : 0;
        out.applicable = lockedAmount > 0;
        out.reason = "locked";
        return out;
      }

      // Not yet locked → compute what it WOULD be right now.
      var snap = {
        dueDate:         iDueDate     >= 0 ? row[iDueDate]                            : null,
        currentAmount:   iCurrent     >= 0 ? (parseNumberSafe(row[iCurrent])   || 0) : 0,
        arrears:         iArrears     >= 0 ? (parseNumberSafe(row[iArrears])   || 0) : 0,
        surcharges:      iSurch       >= 0 ? (parseNumberSafe(row[iSurch])     || 0) : 0,
        discounts:       iDiscounts   >= 0 ? (parseNumberSafe(row[iDiscounts]) || 0) : 0,
        surchargeWaived: iSurchWaived >= 0 ? String(row[iSurchWaived] || "").trim()  : "NO"
      };
      var preview = computeLatePenaltyForBill_(snap, new Date());
      out.amount     = preview.amount;
      out.base       = preview.base;
      out.applicable = preview.applicable;
      out.reason     = preview.reason;
      return out;
    }
    out.reason = "bill-not-found";
  } catch (e) {
    out.reason = "error:" + e.message;
  }
  return out;
}

// POST { action:'processpriorityorder', AccountNo, BillID, AmountPaid, ... }
// Applies the split atomically: updates Billing row, updates each
// CustomerPayables row, appends ONE Sales row carrying the breakdown.
function handleProcessPriorityOrder(body) {
  try {
    var accountNo     = String(body.AccountNo     || body.accountNo     || "").trim();
    var billId        = String(body.BillID        || body.billId        || "").trim();
    var customer      = String(body.Customer      || body.customer      || "").trim();
    var address       = String(body.Address       || body.address       || "").trim();
    var meterNo       = String(body.MeterNo       || body.meterNo       || "").trim();
    var billingMonth  = String(body.BillingMonth  || body.billingMonth  || "").trim();
    var paymentMethod = String(body.PaymentMethod || body.paymentMethod || "CASH").trim().toUpperCase();
    var cashierId     = String(body.CashierID     || body.cashierId     || "").trim();
    var deviceId      = String(body.DeviceID      || body.deviceId      || "WEB-PORTAL").trim();
    var remarks       = String(body.Remarks       || body.remarks       || "").trim();
    var cashReceived  = parseAmount(body.AmountPaid !== undefined ? body.AmountPaid : body.amountPaid);
    var excessTreatment = String(body.ExcessPaymentTreatment || body.excessPaymentTreatment || "APPLY_OBLIGATIONS").trim().toUpperCase();

    // PWD / Senior Citizen discount — treated as virtual cash added to the
    // payment budget (mirrors the on-screen split preview in the frontend).
    var discountAmount  = parseAmount(body.DiscountAmount  !== undefined ? body.DiscountAmount  : body.discountAmount)  || 0;
    var discountType    = String(body.DiscountType   || body.discountType   || "NONE").trim().toUpperCase();
    var discountId      = String(body.DiscountID     || body.discountId     || "").trim();
    var discountPercent = parseAmount(body.DiscountPercent !== undefined ? body.DiscountPercent : body.discountPercent) || 0;

    // Parse optional multi-target selection. Accepts JSON string (typical
    // from fetch payloads) or an already-parsed array. Older callers omit
    // this entirely and get the legacy all-payables waterfall.
    var selectedPayableIds = [];
    var spiRaw = body.SelectedPayableIds || body.selectedPayableIds;
    if (typeof spiRaw === "string" && spiRaw.trim()) {
      try { var parsed = JSON.parse(spiRaw); if (Array.isArray(parsed)) selectedPayableIds = parsed; } catch (_e) {}
    } else if (Array.isArray(spiRaw)) {
      selectedPayableIds = spiRaw;
    }

    var withholdingTax = Math.max(parseAmount(body.WithholdingTax || body.withholdingTax || 0) || 0, 0);
    var ewtCertNo      = String(body.EWTCertNo || body.ewtCertNo || "").trim();

    if (!accountNo)     return jsonResponse({ ok: false, error: "AccountNo is required." });
    if (!cashierId)     return jsonResponse({ ok: false, error: "CashierID is required." });
    if (cashReceived === null || cashReceived < 0) {
      return jsonResponse({ ok: false, error: "AmountPaid cannot be negative." });
    }
    if (cashReceived <= 0 && withholdingTax <= 0) {
      return jsonResponse({ ok: false, error: "AmountPaid must be greater than 0." });
    }

    // Lock the late penalty BEFORE computing the split, so computePaymentSplit_
    // reads the bumped Balance and treats the penalty as a priority bucket.
    // Honors LatePenaltyWaived flag the cashier ticked. No-op if there's no
    // BillID (advance / payables-only payments).
    var latePenaltyWaiveRequested = String(
      body.LatePenaltyWaived || body.latePenaltyWaived || "NO"
    ).trim().toUpperCase() === "YES";
    var lpResult = { amount: 0, base: 0, locked: false, waived: false, alreadyApplied: false };
    if (billId) {
      try {
        var bSheetEarly = getBillingSheet();
        var bDataEarly  = bSheetEarly.getDataRange().getValues();
        if (bDataEarly.length > 1) {
          var bHEarly = bDataEarly[0].map(function(h){ return String(h || "").trim(); });
          var iBE_Bill    = findHeaderIndex(bHEarly, ["BillID", "Bill ID"]);
          var iBE_Due     = findHeaderIndex(bHEarly, ["DueDate", "Due Date"]);
          var iBE_Curr    = findHeaderIndex(bHEarly, ["CurrentAmount", "Current Amount"]);
          var iBE_Arr     = findHeaderIndex(bHEarly, ["Arrears"]);
          var iBE_Surch   = findHeaderIndex(bHEarly, ["Surcharges"]);
          var iBE_SurchW  = findHeaderIndex(bHEarly, ["SurchargeWaived"]);
          var iBE_Total   = findHeaderIndex(bHEarly, ["TotalAmountDue", "Total Amount Due"]);
          var iBE_Bal     = findHeaderIndex(bHEarly, ["Balance"]);
          for (var ie = 1; ie < bDataEarly.length; ie++) {
            var rbe = iBE_Bill >= 0 ? String(bDataEarly[ie][iBE_Bill] || "").trim() : "";
            if (!rbe || toCanonical(rbe) !== toCanonical(billId)) continue;
            var rowEarly = bDataEarly[ie];
            var snapshot = {
              dueDate:         iBE_Due    >= 0 ? rowEarly[iBE_Due]                              : null,
              currentAmount:   iBE_Curr   >= 0 ? (parseAmount(rowEarly[iBE_Curr])   || 0)      : 0,
              arrears:         iBE_Arr    >= 0 ? (parseAmount(rowEarly[iBE_Arr])    || 0)      : 0,
              surcharges:      iBE_Surch  >= 0 ? (parseAmount(rowEarly[iBE_Surch])  || 0)      : 0,
              surchargeWaived: iBE_SurchW >= 0 ? String(rowEarly[iBE_SurchW] || "").trim()      : "NO"
            };
            lpResult = applyLatePenaltyIfNeeded_(
              bSheetEarly, ie + 1, snapshot, new Date(),
              latePenaltyWaiveRequested, cashierId
            );
            // First lock → bump TotalAmountDue + Balance so split sees the
            // expanded obligation. Repeat payments leave the bumped row alone.
            if (lpResult.locked && !lpResult.alreadyApplied && lpResult.amount > 0) {
              var prevTotal = iBE_Total >= 0 ? (parseAmount(rowEarly[iBE_Total]) || 0) : 0;
              var prevBal   = iBE_Bal   >= 0 ? (parseAmount(rowEarly[iBE_Bal])   || 0) : 0;
              if (iBE_Total >= 0) bSheetEarly.getRange(ie + 1, iBE_Total + 1)
                .setValue(Math.round((prevTotal + lpResult.amount) * 100) / 100);
              if (iBE_Bal   >= 0) bSheetEarly.getRange(ie + 1, iBE_Bal   + 1)
                .setValue(Math.round((prevBal   + lpResult.amount) * 100) / 100);
            }
            break;
          }
        }
      } catch (lpEx) {
        Logger.log("processpriorityorder: late-penalty lock failed (non-fatal): " + lpEx.toString());
      }
    }

    // Add discount and withholding tax to the effective budget so it clears
    // the same portion of the balance as the frontend preview showed the cashier.
    // Both are virtual cash that cannot be returned as change.
    var effectiveCash = Math.round((cashReceived + discountAmount + withholdingTax) * 100) / 100;
    var split = computePaymentSplit_(accountNo, billId, effectiveCash, excessTreatment, selectedPayableIds);

    if (split.waterTotal <= 0 && split.payablesTotal <= 0 && split.advanceAmount <= 0) {
      return jsonResponse({ ok: false, error: "Nothing to apply — the customer has no outstanding balance." });
    }

    var now         = new Date();
    var salesSheet  = getWebSalesSheet();
    ensureSalesHeaders();
    var saleId      = generateSaleID(now);
    var receiptNo   = generateReceiptNo(salesSheet);
    var paymentDate = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

    // ── 1. Update Billing row (if a bill was targeted) ─────────────
    if (split.billRowSnapshot && split.waterTotal > 0) {
      var bSheet = getBillingSheet();
      var bH     = bSheet.getRange(1, 1, 1, bSheet.getLastColumn()).getValues()[0]
                         .map(function(h){ return String(h || "").trim(); });
      var iBPaid    = findHeaderIndex(bH, ["AmountPaid"]);
      var iBBal     = findHeaderIndex(bH, ["Balance"]);
      var iBStat    = findHeaderIndex(bH, ["PaymentStatus", "Payment Status"]);
      var iBLastSale= findHeaderIndex(bH, ["LastSaleID", "Last Sale ID"]);
      var snap      = split.billRowSnapshot;
      var newPaid   = Math.round((snap.amountPaid + split.waterTotal) * 100) / 100;
      var newBal    = split.billBalanceAfter;
      var newStatus = newBal <= 0.009 ? "PAID" : "PARTIAL";
      var row       = snap.rowNumber;
      if (iBPaid     >= 0) bSheet.getRange(row, iBPaid     + 1).setValue(newPaid);
      if (iBBal      >= 0) bSheet.getRange(row, iBBal      + 1).setValue(newBal);
      if (iBStat     >= 0) bSheet.getRange(row, iBStat     + 1).setValue(newStatus);
      if (iBLastSale >= 0) bSheet.getRange(row, iBLastSale + 1).setValue(saleId);
    }

    // ── 2a. Apply installmentBill share back to underlying CustomerPayables ─
    // When this month's amortization is paid via the bill, the matching
    // CustomerPayables rows must be decremented by the same amount so the
    // plan's Balance walks down month by month.
    if (split.installmentAllocations.length) {
      var cpSheetI = getCustomerPayablesSheet_();
      if (cpSheetI) {
        var cpHI = cpSheetI.getRange(1, 1, 1, cpSheetI.getLastColumn()).getValues()[0]
                            .map(function(h){ return String(h || "").trim(); });
        var iIPaid    = findHeaderIndex(cpHI, ["AmountPaid"]);
        var iIBal     = findHeaderIndex(cpHI, ["Balance"]);
        var iIStat    = findHeaderIndex(cpHI, ["Status"]);
        var iILastPay = findHeaderIndex(cpHI, ["LastPaymentDate"]);

        for (var ii = 0; ii < split.installmentAllocations.length; ii++) {
          var iAlloc = split.installmentAllocations[ii];
          if (iAlloc.rowNumber <= 0) continue;
          var iRow = cpSheetI.getRange(iAlloc.rowNumber, 1, 1, cpSheetI.getLastColumn()).getValues()[0];
          var iPrevPaid = iIPaid >= 0 ? (parseAmount(iRow[iIPaid]) || 0) : 0;
          var iPrevBal  = iIBal  >= 0 ? parseAmount(iRow[iIBal])    : null;
          if (iPrevBal === null || isNaN(iPrevBal)) iPrevBal = iAlloc.applied;
          var iNewPaid = Math.round((iPrevPaid + iAlloc.applied) * 100) / 100;
          var iNewBal  = Math.max(Math.round((iPrevBal - iAlloc.applied) * 100) / 100, 0);
          var iNewStat = iNewBal <= 0.009 ? PAYABLE_STATUS_PAID : PAYABLE_STATUS_PARTIAL;
          if (iIPaid    >= 0) cpSheetI.getRange(iAlloc.rowNumber, iIPaid    + 1).setValue(iNewPaid);
          if (iIBal     >= 0) cpSheetI.getRange(iAlloc.rowNumber, iIBal     + 1).setValue(iNewBal);
          if (iIStat    >= 0) cpSheetI.getRange(iAlloc.rowNumber, iIStat    + 1).setValue(iNewStat);
          if (iILastPay >= 0) cpSheetI.getRange(iAlloc.rowNumber, iILastPay + 1).setValue(paymentDate);
        }
      }
    }

    // ── 2b. Update each affected CustomerPayables row (overflow) ──
    if (split.payablesAllocations.length) {
      var cpSheet = getCustomerPayablesSheet_();
      if (cpSheet) {
        var cpH = cpSheet.getRange(1, 1, 1, cpSheet.getLastColumn()).getValues()[0]
                          .map(function(h){ return String(h || "").trim(); });
        var iCPPaid    = findHeaderIndex(cpH, ["AmountPaid"]);
        var iCPBal     = findHeaderIndex(cpH, ["Balance"]);
        var iCPStat    = findHeaderIndex(cpH, ["Status"]);
        var iCPLastPay = findHeaderIndex(cpH, ["LastPaymentDate"]);

        for (var a = 0; a < split.payablesAllocations.length; a++) {
          var alloc = split.payablesAllocations[a];
          // Re-read current row so concurrent edits don't trample
          var cpRow = cpSheet.getRange(alloc.rowNumber, 1, 1, cpSheet.getLastColumn()).getValues()[0];
          var prevPaid = iCPPaid >= 0 ? (parseAmount(cpRow[iCPPaid]) || 0) : 0;
          var prevBal  = iCPBal  >= 0 ? parseAmount(cpRow[iCPBal])    : null;
          if (prevBal === null || isNaN(prevBal)) prevBal = alloc.balanceBefore;
          var newCPPaid = Math.round((prevPaid + alloc.applied) * 100) / 100;
          var newCPBal  = Math.max(Math.round((prevBal - alloc.applied) * 100) / 100, 0);
          var newCPStat = newCPBal <= 0.009 ? PAYABLE_STATUS_PAID : PAYABLE_STATUS_PARTIAL;
          if (iCPPaid    >= 0) cpSheet.getRange(alloc.rowNumber, iCPPaid    + 1).setValue(newCPPaid);
          if (iCPBal     >= 0) cpSheet.getRange(alloc.rowNumber, iCPBal     + 1).setValue(newCPBal);
          if (iCPStat    >= 0) cpSheet.getRange(alloc.rowNumber, iCPStat    + 1).setValue(newCPStat);
          if (iCPLastPay >= 0) cpSheet.getRange(alloc.rowNumber, iCPLastPay + 1).setValue(paymentDate);
        }
      }
    }

    // ── 2c. Auto-release HELD pipe-hose advance credits ──────────
    // After all payable updates land, scan the customer's CustomerPayables:
    // if every INSTALLATION_FEE row is now PAID and there are HELD
    // ADVANCE_PAYMENT rows tagged with the pipe-hose description, release
    // them (status HELD → PAID, amountPaid → net, balance → 0). Customer now
    // has the ₱250 credit usable on future bills, exactly as if they had
    // chosen Full Payment at application time.
    try {
      var cpRel = getCustomerPayablesSheet_();
      if (cpRel && cpRel.getLastRow() >= 2) {
        var cpRelData = cpRel.getDataRange().getValues();
        var cpRelH    = cpRelData[0].map(function(h){ return String(h || "").trim(); });
        var iRelAcct  = findHeaderIndex(cpRelH, ["AccountNo"]);
        var iRelType  = findHeaderIndex(cpRelH, ["PayableType"]);
        var iRelStat  = findHeaderIndex(cpRelH, ["Status"]);
        var iRelDesc  = findHeaderIndex(cpRelH, ["Description"]);
        var iRelPaid  = findHeaderIndex(cpRelH, ["AmountPaid"]);
        var iRelBal   = findHeaderIndex(cpRelH, ["Balance"]);
        var iRelNet   = findHeaderIndex(cpRelH, ["NetAmount"]);
        var iRelLast  = findHeaderIndex(cpRelH, ["LastPaymentDate"]);

        var installFullyPaid = true;   // true unless we find an unpaid INSTALLATION_FEE row
        var anyInstall       = false;  // need at least one INSTALLATION_FEE to consider release
        var heldRows         = [];

        for (var rci = 1; rci < cpRelData.length; rci++) {
          var rcRow  = cpRelData[rci];
          var rcAcc  = iRelAcct >= 0 ? String(rcRow[iRelAcct] || "").trim() : "";
          if (rcAcc.toLowerCase() !== accountNo.toLowerCase()) continue;
          var rcType = iRelType >= 0 ? String(rcRow[iRelType] || "").trim().toUpperCase() : "";
          var rcStat = iRelStat >= 0 ? String(rcRow[iRelStat] || "").trim().toUpperCase() : "";
          var rcDesc = iRelDesc >= 0 ? String(rcRow[iRelDesc] || "").trim() : "";

          if (rcType === "INSTALLATION_FEE") {
            anyInstall = true;
            if (rcStat !== PAYABLE_STATUS_PAID) installFullyPaid = false;
          }
          if (rcType === "ADVANCE_PAYMENT" && rcStat === PAYABLE_STATUS_HELD &&
              rcDesc.indexOf("Pipe hose unavailable") >= 0) {
            heldRows.push({
              rowNumber: rci + 1,
              netAmt:    iRelNet >= 0 ? (parseAmount(rcRow[iRelNet]) || PIPE_HOSE_DEDUCT_AMOUNT) : PIPE_HOSE_DEDUCT_AMOUNT
            });
          }
        }

        if (anyInstall && installFullyPaid && heldRows.length) {
          for (var hr = 0; hr < heldRows.length; hr++) {
            var hRow = heldRows[hr];
            if (iRelPaid >= 0) cpRel.getRange(hRow.rowNumber, iRelPaid + 1).setValue(hRow.netAmt);
            if (iRelBal  >= 0) cpRel.getRange(hRow.rowNumber, iRelBal  + 1).setValue(0);
            if (iRelStat >= 0) cpRel.getRange(hRow.rowNumber, iRelStat + 1).setValue(PAYABLE_STATUS_PAID);
            if (iRelLast >= 0) cpRel.getRange(hRow.rowNumber, iRelLast + 1).setValue(paymentDate);
            if (iRelDesc >= 0) {
              var oldDesc = String(cpRel.getRange(hRow.rowNumber, iRelDesc + 1).getValue() || "");
              cpRel.getRange(hRow.rowNumber, iRelDesc + 1).setValue(
                oldDesc.replace(/HELD until installation fee is fully paid/i,
                                "released " + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd") +
                                " — credit available on next bill")
              );
            }
          }
        }
      }
    } catch (relEx) {
      Logger.log("HELD advance auto-release error: " + relEx.toString());
    }

    // ── 3. Append ONE Sales row with full breakdown ───────────────
    var headers  = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0]
                              .map(function(h){ return String(h || "").trim(); });
    var collType = split.advanceAmount > 0 && split.waterTotal === 0 && split.payablesTotal === 0
                 ? "ADVANCE_PAYMENT"
                 : split.payablesTotal > 0 && split.waterTotal === 0
                 ? (split.payablesAllocations.length === 1
                    ? split.payablesAllocations[0].payableType
                    : "OTHER")
                 : "WATER_BILL"; // mixed or water-dominant rows tag as water for legacy daily-sales
    var billingMonthOut = billingMonth;
    if (!billingMonthOut && split.billRowSnapshot) {
      // try to pull from the bill row
      try {
        var bSheet2 = getBillingSheet();
        var bH2 = bSheet2.getRange(1, 1, 1, bSheet2.getLastColumn()).getValues()[0]
                          .map(function(h){ return String(h || "").trim(); });
        var iBM = findHeaderIndex(bH2, ["BillingMonth", "Billing Month"]);
        if (iBM >= 0) {
          var bm = bSheet2.getRange(split.billRowSnapshot.rowNumber, iBM + 1).getValue();
          billingMonthOut = normalizeBillingMonth_(bm);
        }
      } catch(_e2) {}
    }

    var salesRow = {
      "SaleID":             saleId,
      "ReceiptNo":          receiptNo,
      "BillID":             billId || "",
      "BillingMonth":       billingMonthOut || "",
      "AccountNo":          accountNo,
      "Customer":           customer,
      "Address":            address,
      "MeterNo":            meterNo,
      "AmountPaid":         cashReceived,
      "WithholdingTax":     withholdingTax,
      "EWTCertNo":          ewtCertNo,
      "ArrearsCovered":     split.arrearsAmount,
      "SurchargesCovered":  split.surchargeAmount,
      "InstallmentAmount":  split.installmentBill,
      "Advances":           0,
      "ChangeAmount":       split.changeAmount,
      "PaymentMethod":      paymentMethod,
      "CashierID":          cashierId,
      "DeviceID":           deviceId,
      "PaymentDate":        paymentDate,
      "Remarks":            remarks,
      "CollectionType":     collType,
      "ItemDescription":    split.advanceAmount > 0 && split.waterTotal === 0 && split.payablesTotal === 0
                             ? "Advance payment"
                             : (split.payablesTotal > 0 && split.waterTotal > 0
                                ? "Water bill + Other payables (split)"
                                : (split.payablesTotal > 0 ? "Other payables" : "Water Bill")),
      "Quantity":           1,
      "UnitPrice":          cashReceived,
      "GrossAmount":        cashReceived,
      "DiscountAmount":     discountAmount,
      "DiscountType":       discountType !== "NONE" ? discountType : "",
      "DiscountID":         discountId,
      "DiscountPercent":    discountPercent || 0,
      "NetAmount":          Math.round((split.waterTotal + split.payablesTotal + split.advanceAmount) * 100) / 100,
      "PaymentPlan":        "FULL",
      "ApplicationID":      "",
      "WaterAmount":        split.waterTotal,
      "PayablesAmount":     split.payablesTotal,
      "PayablesBreakdown":  split.breakdownText,
      "LatePenaltyCovered": split.latePenaltyAmount || 0
    };

    salesSheet.appendRow(headers.map(function(h){
      return salesRow.hasOwnProperty(h) ? salesRow[h] : "";
    }));

    // ── 4. Write CollectionItems rows (segregated reporting) ──────
    try {
      // Water portion EXCLUDES installmentBill AND latePenaltyAmount —
      // installment goes under the underlying payable's category, and the
      // late-payment penalty gets its own "Late Payment Collection" line.
      var pureWaterAmount = Math.round(
        (split.surchargeAmount + split.arrearsAmount + split.currentAmount) * 100
      ) / 100;
      if (pureWaterAmount > 0) {
        writeCollectionItem_(saleId, receiptNo, "WATER_BILL", "Water bill payment",
          billId || "", accountNo, customer,
          1, "bill", pureWaterAmount, pureWaterAmount, 0, pureWaterAmount, pureWaterAmount,
          "Water Collection", remarks, paymentDate, cashierId);
      }
      if ((split.latePenaltyAmount || 0) > 0.009) {
        writeCollectionItem_(saleId, receiptNo, "LATE_PENALTY", "Late Payment Penalty",
          billId || "", accountNo, customer,
          1, "bill",
          split.latePenaltyAmount, split.latePenaltyAmount, 0,
          split.latePenaltyAmount, split.latePenaltyAmount,
          "Late Payment Collection", remarks, paymentDate, cashierId);
      }
      if (split.advanceAmount > 0) {
        writeCollectionItem_(saleId, receiptNo, "ADVANCE_PAYMENT", "Advance payment",
          "", accountNo, customer,
          1, "payment", split.advanceAmount, split.advanceAmount, 0, split.advanceAmount, split.advanceAmount,
          "Advance Payment", remarks, paymentDate, cashierId);
      }
      // Per-payable installment-paid lines (this month's amortization)
      for (var ix = 0; ix < split.installmentAllocations.length; ix++) {
        var ia2 = split.installmentAllocations[ix];
        var iCat = ia2.payableType === "INSTALLATION_FEE" ? "Installation Collection"
                 : ia2.payableType === "PIPE_HOSE"        ? "Pipe Hose Collection"
                 : ia2.payableType === "SURCHARGE"        ? "Surcharge Collection"
                 : "Installment Collection";
        writeCollectionItem_(saleId, receiptNo, ia2.payableType,
          (ia2.label || ia2.payableType) + " (monthly amortization)",
          ia2.payableId, accountNo, customer,
          1, "month", ia2.applied, ia2.applied, 0, ia2.applied, ia2.applied,
          iCat, remarks, paymentDate, cashierId);
      }
      for (var ci = 0; ci < split.payablesAllocations.length; ci++) {
        var al = split.payablesAllocations[ci];
        var cat = al.payableType === "INSTALLATION_FEE" ? "Installation Collection"
                : al.payableType === "PIPE_HOSE"        ? "Pipe Hose Collection"
                : al.payableType === "SURCHARGE"        ? "Surcharge Collection"
                : "Other Fees";
        writeCollectionItem_(saleId, receiptNo, al.payableType, al.description || al.payableType,
          al.payableId, accountNo, customer,
          1, "unit", al.applied, al.applied, 0, al.applied, al.applied,
          cat, remarks, paymentDate, cashierId);
      }
    } catch (ciEx) {
      Logger.log("CollectionItems split-write skipped: " + ciEx.toString());
    }

    return jsonResponse({
      ok:                 true,
      success:            true,
      message:            "Payment processed",
      SaleID:             saleId,
      ReceiptNo:          receiptNo,
      BillID:             billId,
      BillingMonth:       billingMonthOut || "",
      AmountReceived:     cashReceived,
      WithholdingTax:     withholdingTax,
      EWTCertNo:          ewtCertNo,
      DiscountAmount:     discountAmount,
      DiscountType:       discountType !== "NONE" ? discountType : "",
      DiscountID:         discountId,
      DiscountPercent:    discountPercent || 0,
      AmountApplied:      Math.round((split.waterTotal + split.payablesTotal + split.advanceAmount) * 100) / 100,
      WaterAmount:        split.waterTotal,
      PayablesAmount:     split.payablesTotal,
      AdvanceAmount:      split.advanceAmount,
      ChangeAmount:       split.changeAmount,
      Unallocated:        split.unallocated,
      BillBalanceAfter:   split.billBalanceAfter,
      PaymentStatus:      split.billBalanceAfter <= 0.009 && split.unallocated === 0 ? "PAID" : "PARTIAL",
      Split:              split,
      PaymentDate:        paymentDate,
      LatePenaltyLocked:  lpResult.amount || 0,
      LatePenaltyCovered: split.latePenaltyAmount || 0,
      LatePenaltyWaived:  lpResult.waived ? "YES" : "NO",
      LatePenaltyBase:    lpResult.base || 0
    });
  } catch (ex) {
    Logger.log("handleProcessPriorityOrder error: " + ex.toString());
    return jsonResponse({ ok: false, error: "processpriorityorder: " + ex.message });
  }
}

// Handles the full "New Application" flow:
// - Saves customer (PENDING by default)
// - Writes one CustomerPayables row per payable item (may be 0)
// - Creates Sales + CollectionItems rows only when AmountPaid > 0
// Expects body.Payables: JSON string array of payable objects, or empty.
function handleAddApplication(body) {
  try {
    if (!body.Status) body.Status = CUSTOMER_STATUS_ACTIVE;

    // Normalize field aliases → actual CustomerDetails column names
    var cSheet = getCustomerSheet();
    body.CustomerName  = String(body.CustomerName  || body.Customer    || body.CustomerId  || "").trim();
    body.AccountType   = String(body.AccountType   || body.Type        || "").trim();
    body.AccountStatus = String(body.AccountStatus || body.Status      || CUSTOMER_STATUS_ACTIVE).trim();
    body.ContactNo     = String(body.ContactNo     || "").trim();
    body.MeterNo       = String(body.MeterNo       || "").trim();

    // ConnectionDate: always stamp today for new applications (auto-approved)
    if (!String(body.ConnectionDate || "").trim()) {
      body.ConnectionDate = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
    }

    // Auto-generate AccountNo if not provided
    if (!String(body.AccountNo || "").trim()) {
      var nextRow = cSheet.getLastRow() + 1;
      body.AccountNo = body.MeterNo
        ? body.MeterNo + "-" + nextRow
        : "APP-" + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyyMMdd") +
          "-" + String(Math.floor(Math.random() * 9000 + 1000));
    }

    // ── 1. Save customer row ────────────────────────────────────
    var cHeaders = cSheet.getRange(1, 1, 1, cSheet.getLastColumn()).getValues()[0];
    var newRow   = cHeaders.map(function(h) {
      var col = h.toString().trim();
      return (col && body[col] !== undefined) ? body[col] : "";
    });
    cSheet.appendRow(newRow);
    var customerRow = cSheet.getLastRow();

    var appId     = String(body.ApplicationID || body.applicationId || "").trim();
    var accountNo = String(body.AccountNo     || "").trim();
    var customer  = String(body.CustomerName  || "").trim();
    var address   = String(body.Address       || "").trim();
    var meterNo   = String(body.MeterNo       || "").trim();
    var cashierId = String(body.CashierID     || body.cashierId     || "").trim();

    // Auto-generate ApplicationID if not provided
    if (!appId) {
      appId = "APP-" + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyyMMdd") +
              "-" + String(Math.floor(Math.random() * 9000 + 1000));
    }

    // ── 1b. Baseline meter reading ─────────────────────────────
    // When InitialReading is supplied (re-used meter with non-zero starting
    // dial), append one row to Readings with PrevRdg = PresRdg = initial and
    // Consumption = 0. The next real reading will then find this as its
    // previous value instead of defaulting to 0 and inflating consumption.
    var initialReadingRaw = body.InitialReading;
    var initialReadingNum = (initialReadingRaw === '' || initialReadingRaw === null || initialReadingRaw === undefined)
      ? NaN
      : parseFloat(initialReadingRaw);
    if (!isNaN(initialReadingNum) && initialReadingNum > 0 && meterNo) {
      try {
        var rdgSheet = getReadingsSheet();
        ensureReadingsHeaders(rdgSheet);
        var rNow         = new Date();
        var rTimestamp   = Utilities.formatDate(rNow, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
        var rReadingDate = Utilities.formatDate(rNow, Session.getScriptTimeZone(), "yyyy-MM-dd");
        var rReadingId   = "RDG-INIT-" + Utilities.formatDate(rNow, Session.getScriptTimeZone(), "yyyyMMddHHmmss") +
                           "-" + String(Math.floor(Math.random() * 900 + 100));
        var rHMap        = getHeaderMap(rdgSheet.getRange(1, 1, 1, rdgSheet.getLastColumn()).getValues()[0]);
        var rRow         = new Array(READINGS_HEADERS.length).fill("");
        rRow[rHMap["ReadingID"]]    = rReadingId;
        rRow[rHMap["Timestamp"]]    = rTimestamp;
        rRow[rHMap["ReaderID"]]     = cashierId || "SYSTEM";
        rRow[rHMap["AccountNo"]]    = accountNo;
        rRow[rHMap["Customer"]]     = customer;
        rRow[rHMap["MeterNo"]]      = meterNo;
        rRow[rHMap["PrevRdg"]]      = initialReadingNum;
        rRow[rHMap["PresRdg"]]      = initialReadingNum;
        rRow[rHMap["ReadingDate"]]  = rReadingDate;
        rRow[rHMap["Consumption"]]  = 0;
        rRow[rHMap["BillingMonth"]] = "INITIAL";
        rRow[rHMap["DeviceID"]]     = "WEB-PORTAL-INIT";
        rdgSheet.appendRow(rRow);
      } catch (irEx) {
        Logger.log("Initial baseline reading write skipped: " + irEx.toString());
      }
    }

    // ── 2. Parse payables array ────────────────────────────────
    var payablesRaw = body.Payables || null;
    if (typeof payablesRaw === "string") {
      try { payablesRaw = JSON.parse(payablesRaw); } catch(e) { payablesRaw = null; }
    }
    var payables = Array.isArray(payablesRaw) ? payablesRaw : [];

    // ── 2b. Pipe-hose-unavailable expansion ─────────────────────
    // When an INSTALLATION_FEE payable carries pipeHoseUnavailable=true,
    // pair it with an ADVANCE_PAYMENT row for the ₱250 pipe-hose portion:
    //   • FULL Payment plan        → advance status=PAID (credit available now)
    //   • INSTALLMENT plan         → advance status=HELD (locked until the
    //                                installation fee balance hits ₱0, then
    //                                auto-released by handleProcessPriorityOrder)
    // The cashier still collects whatever the plan calls for (full ₱7,500 or
    // the downpayment); the held advance only releases once the customer has
    // settled the installation in full.
    var expandedPayables = [];
    for (var px = 0; px < payables.length; px++) {
      var pTypeX = String(payables[px].payableType || payables[px].PayableType || "OTHER").trim().toUpperCase();
      var pPlanX = String(payables[px].paymentPlan || payables[px].PaymentPlan || "FULL").trim().toUpperCase();
      var pipeFlagRaw = payables[px].pipeHoseUnavailable !== undefined
                         ? payables[px].pipeHoseUnavailable
                         : payables[px].PipeHoseUnavailable;
      var pipeFlag = (pipeFlagRaw === true || String(pipeFlagRaw || "").toLowerCase() === "true");
      expandedPayables.push(payables[px]);
      if (pTypeX === "INSTALLATION_FEE" && pipeFlag) {
        var isInstallment = (pPlanX === "INSTALLMENT");
        // The advance row is always FUNDED (AmountPaid = NetAmount, Balance = 0)
        // — it represents the customer's ₱250 entitlement. The plan only
        // determines availability: FULL → PAID (consumable on next bill);
        // INSTALLMENT → HELD (locked until the installation fee balance hits 0,
        // then auto-released to PAID by handleProcessPriorityOrder).
        expandedPayables.push({
          payableType:    "ADVANCE_PAYMENT",
          description:    isInstallment
            ? "Pipe hose unavailable at installation — ₱" + PIPE_HOSE_DEDUCT_AMOUNT +
              " advance HELD until installation fee is fully paid"
            : "Pipe hose unavailable at installation — ₱" + PIPE_HOSE_DEDUCT_AMOUNT +
              " credit redeemable on first water bill",
          grossAmount:    PIPE_HOSE_DEDUCT_AMOUNT,
          netAmount:      PIPE_HOSE_DEDUCT_AMOUNT,
          amountPaid:     PIPE_HOSE_DEDUCT_AMOUNT,
          paymentPlan:    "FULL",
          status:         isInstallment ? PAYABLE_STATUS_HELD : null,
          paymentMethod:  String(payables[px].paymentMethod || payables[px].PaymentMethod || "CASH")
        });
      }
    }
    payables = expandedPayables;

    var payablesSaved  = [];
    var allSaleIds     = [];
    var allReceiptNos  = [];
    var totalPaidNow   = 0;
    var activated      = false;
    var salesSheet     = null; // lazy init only if payment needed

    for (var i = 0; i < payables.length; i++) {
      var p       = payables[i];
      var pType   = String(p.payableType   || p.PayableType   || "OTHER").trim().toUpperCase();
      var pDesc   = String(p.description   || p.Description   || pType).trim();
      var pItemD  = String(p.itemDescription || p.ItemDescription || pDesc).trim();
      var pPlan   = String(p.paymentPlan   || p.PaymentPlan   || "FULL").trim().toUpperCase();
      if (pPlan === "PAY_LATER" || pPlan === "NONE" || pPlan === "PAYLATER") pPlan = "NONE";
      var pRem    = String(p.remarks       || p.Remarks       || "").trim();
      var pUnit   = String(p.unit          || p.Unit          || "unit").trim();
      var pDueDate= String(p.dueDate       || p.DueDate       || "").trim();

      // Amount computations (auto-compute from qty/rate if available)
      var pQty    = parseAmount(p.qty    || p.Qty)    || 1;
      var pRate   = parseAmount(p.rate   || p.Rate)   || 0;
      var pGross  = parseAmount(p.grossAmount  || p.GrossAmount);
      if (pGross === null) pGross = (pType === "PIPE_HOSE" && pRate > 0) ? pQty * pRate : 0;
      var pDisc   = parseAmount(p.discountAmount || p.DiscountAmount) || 0;

      // Server-side enforcement: Installation Fee is a fixed ₱7,500 — ignore
      // any client-supplied gross/discount values. The pipe-hose-unavailable
      // ₱250 credit is now tracked entirely on the paired ADVANCE_PAYMENT row;
      // we no longer carve it out of the installation fee itself. That keeps
      // the customer's installment-plan balance honest (₱7,500 − downpayment,
      // not ₱7,250 − downpayment).
      if (pType === "INSTALLATION_FEE") {
        pGross = INSTALLATION_FEE_FIXED_AMOUNT;
        pDisc  = 0;
        pRate  = INSTALLATION_FEE_FIXED_AMOUNT;
        pQty   = 1;
      }

      var pNet    = parseAmount(p.netAmount || p.NetAmount);
      if (pNet === null) pNet = Math.max(pGross - pDisc, 0);
      if (pType === "INSTALLATION_FEE") pNet = pGross;
      var pPaid   = parseAmount(p.amountPaid || p.AmountPaid) || 0;

      // Installation Fee plan policy (mirrors UI restrictions):
      //   • FULL        → Amount Paid is locked to the (possibly reduced) gross.
      //   • INSTALLMENT → require ≥ ₱3,000 downpayment, else reject.
      //   • Anything else → reject (UI only offers FULL/INSTALLMENT).
      if (pType === "INSTALLATION_FEE") {
        if (pPlan === "FULL") {
          pPaid = pGross;  // ignore client value, lock to gross
        } else if (pPlan === "INSTALLMENT") {
          if (pPaid < INSTALLATION_FEE_INSTALLMENT_MIN_DOWN) {
            return jsonResponse({ ok: false,
              error: "Payable #" + (i + 1) + ": Installment plan requires a minimum downpayment of ₱" +
                     INSTALLATION_FEE_INSTALLMENT_MIN_DOWN + " (40% of ₱" + INSTALLATION_FEE_FIXED_AMOUNT + ")." });
          }
        } else {
          return jsonResponse({ ok: false,
            error: "Payable #" + (i + 1) + ": Installation Fee only allows Full Payment or Installment." });
        }
      }

      var pBal    = Math.max(pNet - pPaid, 0);
      var pTerm   = parseAmount(p.termMonths || p.TermMonths) || 0;
      var pMonDue = parseAmount(p.monthlyDue || p.MonthlyDue);
      if (pPlan === "INSTALLMENT") {
        if ([3, 6, 12].indexOf(Number(pTerm)) === -1) {
          return jsonResponse({ ok: false, error: "Payable #" + (i + 1) + ": Installment term must be 3, 6, or 12 months." });
        }
        pMonDue = Math.round((pBal / pTerm) * 100) / 100;
      }

      // Per-payable status override (e.g. HELD for deferred pipe-hose advances);
      // falls back to auto-computation in writeCustomerPayable_ when not set.
      var pStatusOverride = p.status ? String(p.status).trim().toUpperCase() : null;

      // Write CustomerPayables row
      try {
        writeCustomerPayable_(
          appId, accountNo, customer, address, pType, pDesc, pNet, pPaid, pPlan, pStatusOverride, pRem,
          { meterNo: meterNo, itemDescription: pItemD, qty: pQty, unit: pUnit, rate: pRate,
            grossAmount: pGross, discountAmount: pDisc, netAmount: pNet, dueDate: pDueDate,
            termMonths: pTerm, monthlyDue: pMonDue }
        );
      } catch(cpEx) {
        Logger.log("CustomerPayables write skipped for payable " + i + ": " + cpEx.toString());
      }

      // Create Sales + CollectionItems only when AmountPaid > 0
      if (pPaid > 0) {
        try {
          if (!salesSheet) salesSheet = getWebSalesSheet();
          ensureSalesHeaders();
          var now2       = new Date();
          var saleId     = generateSaleID(now2);
          var receiptNo  = generateReceiptNo(salesSheet);
          var paymentDate= Utilities.formatDate(now2, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
          var pmMethod   = String(p.paymentMethod || p.PaymentMethod || body.PaymentMethod || "CASH").trim().toUpperCase();
          var changeAmt  = Math.max(pPaid - pNet, 0);

          var sHdrs = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0]
                               .map(function(h) { return String(h || "").trim(); });
          var sData = {
            "SaleID": saleId, "ReceiptNo": receiptNo,
            "BillID": appId, "BillingMonth": "", "AccountNo": accountNo,
            "Customer": customer, "Address": address, "MeterNo": meterNo,
            "AmountPaid": pPaid, "ArrearsCovered": 0, "SurchargesCovered": 0,
            "InstallmentAmount": 0, "Advances": 0, "ChangeAmount": changeAmt,
            "PaymentMethod": pmMethod, "CashierID": cashierId,
            "DeviceID": "WEB-PORTAL", "PaymentDate": paymentDate,
            "Remarks": pRem || ("Application payment - " + pDesc),
            "CollectionType": pType, "ItemDescription": pItemD,
            "Quantity": pQty, "UnitPrice": pRate || pGross,
            "GrossAmount": pGross, "DiscountAmount": pDisc, "NetAmount": pNet,
            "PaymentPlan": pPlan, "ApplicationID": appId
          };
          salesSheet.appendRow(sHdrs.map(function(h) { return sData.hasOwnProperty(h) ? sData[h] : ""; }));

          try {
            var ciCat = pType === "INSTALLATION_FEE" ? "Installation Collection"
                      : pType === "PIPE_HOSE"        ? "Pipe Hose Collection"
                      : "Other Fees";
            writeCollectionItem_(saleId, receiptNo, pType, pItemD, appId, accountNo, customer,
              pQty, pUnit, pRate || pGross, pGross, pDisc, pNet, pPaid, ciCat, pRem, paymentDate, cashierId);
          } catch(ciEx) {
            Logger.log("CollectionItems write skipped: " + ciEx.toString());
          }

          allSaleIds.push(saleId);
          allReceiptNos.push(receiptNo);
          totalPaidNow += pPaid;
        } catch(sEx) {
          Logger.log("Sales write skipped for payable " + i + ": " + sEx.toString());
        }
      }

      payablesSaved.push({
        type: pType, description: pDesc,
        grossAmount: pGross, discountAmount: pDisc, netAmount: pNet,
        amountPaid: pPaid, balance: pBal, paymentPlan: pPlan
      });
    }

    // ── 3. Always active — no approval step required ────────────
    activated = true;

    var hasPaid   = totalPaidNow > 0;
    var nPayables = payablesSaved.length;
    var msg = hasPaid
      ? "Customer added and activated. Payment of " + totalPaidNow.toFixed(2) + " recorded."
      : (nPayables > 0
          ? "Customer added and activated with " + nPayables + " payable(s) to be settled."
          : "Customer added and activated.");

    return jsonResponse({
      ok: true, success: true, message: msg,
      customerRow: customerRow, activated: activated,
      applicationId: appId, accountNo: accountNo,
      saleIds: allSaleIds, receiptNos: allReceiptNos,
      totalPaidNow: totalPaidNow,
      payablesSaved: payablesSaved
    });

  } catch (ex) {
    return jsonResponse({ ok: false, error: "addapplication: " + ex.message });
  }
}

// Returns true if ALL UNPAID/PARTIAL installation-fee payables are now covered.
// Activation rule: ACTIVE when the installation fee is fully paid (or ≥50% under DOWNPAYMENT plan).
function isCustomerEligibleForActivation_(accountNo) {
  var sheet = getCustomerPayablesSheet_();
  if (!sheet || sheet.getLastRow() < 2) return false;

  var data = sheet.getDataRange().getValues();
  var h    = data[0].map(function(x) { return String(x || "").trim(); });
  var iAccNo  = findHeaderIndex(h, ["AccountNo"]);
  var iType   = findHeaderIndex(h, ["PayableType"]);
  var iPlan   = findHeaderIndex(h, ["PaymentPlan"]);
  var iOrig   = findHeaderIndex(h, ["OriginalAmount"]);
  var iPaid   = findHeaderIndex(h, ["AmountPaid"]);
  var iStatus = findHeaderIndex(h, ["Status"]);

  var installFeeRows = [];
  for (var i = 1; i < data.length; i++) {
    var rowAccNo = iAccNo >= 0 ? String(data[i][iAccNo] || "").trim() : "";
    if (rowAccNo.toLowerCase() !== accountNo.toLowerCase()) continue;
    var rowType = iType >= 0 ? String(data[i][iType] || "").trim().toUpperCase() : "";
    if (rowType !== "INSTALLATION_FEE") continue;
    var rowStatus = iStatus >= 0 ? String(data[i][iStatus] || "").trim().toUpperCase() : "";
    if (rowStatus === PAYABLE_STATUS_CANCELLED) continue;
    installFeeRows.push({
      plan:   iPlan   >= 0 ? String(data[i][iPlan]   || "FULL").trim().toUpperCase() : "FULL",
      orig:   iOrig   >= 0 ? (parseAmount(data[i][iOrig])   || 0) : 0,
      paid:   iPaid   >= 0 ? (parseAmount(data[i][iPaid])   || 0) : 0,
      status: rowStatus
    });
  }

  if (!installFeeRows.length) return false; // no installation fee → not eligible yet

  return installFeeRows.every(function(r) {
    if (r.status === PAYABLE_STATUS_PAID) return true;
    if (r.plan === "DOWNPAYMENT") return r.paid >= r.orig * 0.5 - 0.01;
    return r.paid >= r.orig - 0.01; // FULL / PARTIAL / INSTALLMENT → fully paid
  });
}

// Flips the customer's Status to "Active" if eligible.  Returns true if changed.
function tryActivateCustomer_(accountNo, customerIdHint, sheet) {
  if (!isCustomerEligibleForActivation_(accountNo)) return false;

  var cSheet  = sheet || getCustomerSheet();
  var data    = cSheet.getDataRange().getValues();
  var h       = data[0].map(function(x) { return String(x || "").trim(); });
  var iAccNo  = findHeaderIndex(h, ["AccountNo"]);
  var iStatus = findHeaderIndex(h, ["Status"]);

  if (iAccNo < 0 || iStatus < 0) return false;

  for (var i = 1; i < data.length; i++) {
    var rowAcc = String(data[i][iAccNo] || "").trim();
    if (rowAcc.toLowerCase() !== accountNo.toLowerCase()) continue;
    var rowStatus = String(data[i][iStatus] || "").trim().toUpperCase();
    if (rowStatus === "PENDING") {
      cSheet.getRange(i + 1, iStatus + 1).setValue(CUSTOMER_STATUS_ACTIVE);
      return true;
    }
  }
  return false;
}

// GET ?op=getcustomerpayables&accountNo=...
function handleGetCustomerPayables(params) {
  try {
    var accountNo = String(params.accountNo || params.AccountNo || "").trim();
    var sheet     = getCustomerPayablesSheet_();
    if (!sheet) return jsonResponse({ ok: true, payables: [], note: "CustomerPayables sheet not found" });
    if (sheet.getLastRow() < 2) return jsonResponse({ ok: true, payables: [] });

    var data = sheet.getDataRange().getValues();
    var h    = data[0].map(function(x) { return String(x || "").trim(); });
    var rows = [];

    for (var i = 1; i < data.length; i++) {
      var obj = {};
      for (var j = 0; j < h.length; j++) {
        if (h[j]) obj[h[j]] = String(data[i][j] || "").trim();
      }
      if (!accountNo || (obj.AccountNo || "").toLowerCase() === accountNo.toLowerCase()) {
        rows.push(obj);
      }
    }
    return jsonResponse({ ok: true, payables: rows });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "getcustomerpayables: " + ex.message });
  }
}

// POST { action:'applypaymenttopayable', payableId, amountPaid, paymentMethod, cashierId }
function handleApplyPaymentToPayable(body) {
  try {
    var payableId     = String(body.payableId  || body.PayableID  || "").trim();
    var extraPayment  = parseAmount(body.amountPaid || body.AmountPaid) || 0;
    var paymentMethod = String(body.paymentMethod || body.PaymentMethod || "CASH").trim().toUpperCase();
    var cashierId     = String(body.cashierId  || body.CashierID  || "").trim();
    var paymentDate   = String(body.paymentDate || body.PaymentDate || Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd")).trim();

    if (!payableId)   return jsonResponse({ ok: false, error: "payableId is required." });
    if (extraPayment <= 0) return jsonResponse({ ok: false, error: "amountPaid must be > 0." });

    var sheet = getCustomerPayablesSheet_();
    if (!sheet) return jsonResponse({ ok: false, error: "CustomerPayables sheet not found." });

    var data = sheet.getDataRange().getValues();
    var h    = data[0].map(function(x) { return String(x || "").trim(); });
    var iPayId  = findHeaderIndex(h, ["PayableID"]);
    var iAccNo  = findHeaderIndex(h, ["AccountNo"]);
    var iOrig   = findHeaderIndex(h, ["OriginalAmount"]);
    var iPaid   = findHeaderIndex(h, ["AmountPaid"]);
    var iBalance= findHeaderIndex(h, ["Balance"]);
    var iStatus = findHeaderIndex(h, ["Status"]);
    var iLastPay= findHeaderIndex(h, ["LastPaymentDate"]);
    var iType   = findHeaderIndex(h, ["PayableType"]);
    var iDesc   = findHeaderIndex(h, ["Description"]);
    var iPlan   = findHeaderIndex(h, ["PaymentPlan"]);
    var iAppId  = findHeaderIndex(h, ["ApplicationID"]);
    var iCust   = findHeaderIndex(h, ["Customer"]);
    var iAddr   = findHeaderIndex(h, ["Address"]);

    for (var i = 1; i < data.length; i++) {
      var rowId = iPayId >= 0 ? String(data[i][iPayId] || "").trim() : "";
      if (rowId !== payableId) continue;

      var orig       = iOrig    >= 0 ? (parseAmount(data[i][iOrig])   || 0) : 0;
      var prevPaid   = iPaid    >= 0 ? (parseAmount(data[i][iPaid])   || 0) : 0;
      var newPaid    = Math.min(prevPaid + extraPayment, orig);
      var newBalance = Math.max(orig - newPaid, 0);
      var newStatus  = newBalance <= 0.009 ? PAYABLE_STATUS_PAID : (newPaid > 0 ? PAYABLE_STATUS_PARTIAL : PAYABLE_STATUS_UNPAID);

      if (iPaid    >= 0) sheet.getRange(i + 1, iPaid    + 1).setValue(newPaid);
      if (iBalance >= 0) sheet.getRange(i + 1, iBalance + 1).setValue(newBalance);
      if (iStatus  >= 0) sheet.getRange(i + 1, iStatus  + 1).setValue(newStatus);
      if (iLastPay >= 0) sheet.getRange(i + 1, iLastPay + 1).setValue(paymentDate);

      // Record in Sales
      var accountNo = iAccNo >= 0 ? String(data[i][iAccNo] || "").trim() : "";
      var customer  = iCust  >= 0 ? String(data[i][iCust]  || "").trim() : "";
      var address   = iAddr  >= 0 ? String(data[i][iAddr]  || "").trim() : "";
      var pType     = iType  >= 0 ? String(data[i][iType]  || "").trim().toUpperCase() : "OTHER";
      var pDesc     = iDesc  >= 0 ? String(data[i][iDesc]  || "").trim() : "";
      var pPlan     = iPlan  >= 0 ? String(data[i][iPlan]  || "FULL").trim().toUpperCase() : "FULL";
      var appId     = iAppId >= 0 ? String(data[i][iAppId] || "").trim() : "";

      var salesSheet   = getWebSalesSheet();
      ensureSalesHeaders();
      var now3         = new Date();
      var saleId       = generateSaleID(now3);
      var receiptNo    = generateReceiptNo(salesSheet);
      var salesHeaders = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0];
      var allCols      = salesHeaders.map(function(hh) { return String(hh || "").trim(); });

      var salesData = {
        "SaleID": saleId, "ReceiptNo": receiptNo,
        "BillID": appId, "BillingMonth": "", "AccountNo": accountNo,
        "Customer": customer, "Address": address, "MeterNo": "",
        "AmountPaid": extraPayment, "ArrearsCovered": 0, "SurchargesCovered": 0,
        "InstallmentAmount": 0, "Advances": 0, "ChangeAmount": 0,
        "PaymentMethod": paymentMethod, "CashierID": cashierId,
        "DeviceID": "WEB-PORTAL", "PaymentDate": paymentDate,
        "Remarks": "Payable payment - " + pDesc,
        "CollectionType": pType, "ItemDescription": pDesc,
        "Quantity": 1, "UnitPrice": orig,
        "GrossAmount": extraPayment, "DiscountAmount": 0, "NetAmount": extraPayment,
        "PaymentPlan": pPlan, "ApplicationID": appId
      };
      var salesRow = allCols.map(function(col) { return salesData.hasOwnProperty(col) ? salesData[col] : ""; });
      salesSheet.appendRow(salesRow);

      try {
        var ciCategory = pType === "INSTALLATION_FEE" ? "Installation Collection"
                       : pType === "PIPE_HOSE"        ? "Pipe Hose Collection"
                       : "Other Fees";
        writeCollectionItem_(saleId, receiptNo, pType, pDesc, appId, accountNo, customer,
          1, "unit", orig, extraPayment, 0, extraPayment, extraPayment, ciCategory, "", paymentDate, cashierId);
      } catch(ciEx) {
        Logger.log("CollectionItems write skipped: " + ciEx.toString());
      }

      // Check activation
      var activated = false;
      if (accountNo) activated = tryActivateCustomer_(accountNo, customer, null);

      return jsonResponse({
        ok: true, success: true,
        message: activated ? "Payment applied and customer activated" : "Payment applied",
        saleId: saleId, receiptNo: receiptNo,
        newPaid: newPaid, newBalance: newBalance, newStatus: newStatus,
        activated: activated
      });
    }

    return jsonResponse({ ok: false, error: "Payable not found: " + payableId });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "applypaymenttopayable: " + ex.message });
  }
}

// ============================================================
// PROMO MANAGEMENT — admin-defined monthly discounts
// Auto-applied to all ACTIVE customers at bill generation. One Active
// promo per BillingMonth is enforced on add/toggle so the math stays
// unambiguous. Cashier-side payment flows are unaffected — the discount
// is already baked into the bill's Discounts column by the time the
// cashier sees it.
// ============================================================

/**
 * Read all promos (newest first), with an `appliedCount` per promo derived
 * from a single sweep of the Billing sheet. Optional filter: ?billingMonth=
 */
function handleGetPromos(params) {
  try {
    ensurePromosHeaders_();
    var monthFilter = String((params && (params.billingMonth || params.BillingMonth)) || "").trim();

    var sheet = getPromosSheet_();
    var data  = sheet.getDataRange().getValues();
    var promos = [];
    if (data.length > 1) {
      var H = data[0].map(function(h){ return String(h || "").trim(); });
      for (var i = 1; i < data.length; i++) {
        var row = data[i];
        if (!row || row.every(function(c){ return c === "" || c === null; })) continue;
        var obj = rowToObject(H, row);
        var rowMonth = normalizeBillingMonth(obj.BillingMonth);
        if (monthFilter && rowMonth !== normalizeBillingMonth(monthFilter)) continue;
        promos.push({
          rowNumber:        i + 1,
          PromoID:          String(obj.PromoID || "").trim(),
          Name:             String(obj.Name || "").trim(),
          Description:      String(obj.Description || "").trim(),
          BillingMonth:     rowMonth,
          Type:             String(obj.Type || "FIXED").trim().toUpperCase(),
          Amount:           parseNumberSafe(obj.Amount) || 0,
          Cap:              parseNumberSafe(obj.Cap) || 0,
          EligibleStatus:   String(obj.EligibleStatus || "Active").trim(),
          Active:           String(obj.Active || "NO").trim().toUpperCase() === "YES",
          CreatedBy:        String(obj.CreatedBy || "").trim(),
          CreatedDate:      String(obj.CreatedDate || "").trim(),
          LastModifiedBy:   String(obj.LastModifiedBy || "").trim(),
          LastModifiedDate: String(obj.LastModifiedDate || "").trim()
        });
      }
    }

    // Single Billing-sheet sweep → applied count per PromoID.
    var appliedCounts = {};
    try {
      var bSheet = getBillingSheet();
      var bData  = bSheet.getDataRange().getValues();
      if (bData.length > 1) {
        var bH = bData[0].map(function(h){ return String(h || "").trim(); });
        var iPA = findHeaderIndex(bH, ["PromoApplied"]);
        if (iPA >= 0) {
          for (var b = 1; b < bData.length; b++) {
            var raw = String(bData[b][iPA] || "").trim();
            if (!raw) continue;
            try {
              var pa = JSON.parse(raw);
              var pid = pa && pa.promoId ? String(pa.promoId).trim() : "";
              if (pid) appliedCounts[pid] = (appliedCounts[pid] || 0) + 1;
            } catch (_je) { /* malformed JSON — ignore */ }
          }
        }
      }
    } catch (cErr) { Logger.log("getpromos counts: " + cErr.message); }

    for (var p = 0; p < promos.length; p++) {
      promos[p].appliedCount = appliedCounts[promos[p].PromoID] || 0;
    }

    promos.sort(function(a, b) { return (b.CreatedDate || "").localeCompare(a.CreatedDate || ""); });
    return jsonResponse({ ok: true, success: true, promos: promos });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "getpromos: " + ex.message });
  }
}

/**
 * POST { op:'addpromo', Name, BillingMonth, Type, Amount, Cap?, Description?,
 *        Active?, EligibleStatus? }
 * Enforces: one Active promo per BillingMonth — if another is already
 * Active for that month, the new one is created with Active=NO unless
 * `Replace:true` is sent (then the existing one is toggled off).
 */
function handleAddPromo(body) {
  try {
    ensurePromosHeaders_();

    var name   = String(body.Name || body.name || "").trim();
    var month  = normalizeBillingMonth(body.BillingMonth || body.billingMonth);
    var type   = String(body.Type || body.type || "FIXED").trim().toUpperCase();
    var amount = parseNumberSafe(body.Amount !== undefined ? body.Amount : body.amount);
    var cap    = parseNumberSafe(body.Cap !== undefined ? body.Cap : (body.cap || 0)) || 0;
    var desc   = String(body.Description || body.description || "").trim();
    var elig   = String(body.EligibleStatus || body.eligibleStatus || "Active").trim();
    var active = String(body.Active !== undefined ? body.Active : "YES").toString().trim().toUpperCase() === "YES";
    var replace = body.Replace === true || String(body.Replace || "").toUpperCase() === "YES";
    var caller = String(body.CallerEmail || body.callerEmail || "").trim();

    if (!name)   return jsonResponse({ ok: false, error: "Name is required." });
    if (!month)  return jsonResponse({ ok: false, error: "BillingMonth is required (yyyy-MM)." });
    if (type !== "FIXED" && type !== "PERCENT") {
      return jsonResponse({ ok: false, error: "Type must be FIXED or PERCENT." });
    }
    if (amount === null || amount <= 0) {
      return jsonResponse({ ok: false, error: "Amount must be greater than 0." });
    }
    if (type === "PERCENT" && amount > 100) {
      return jsonResponse({ ok: false, error: "Percent Amount must be 0–100." });
    }

    // One-Active-per-month rule
    if (active) {
      var existing = getActivePromoForMonth_(month);
      if (existing) {
        if (replace) {
          // Toggle the existing one off, keep its row.
          var sh = getPromosSheet_();
          var H1 = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0]
                     .map(function(h){ return String(h || "").trim(); });
          var iA = findHeaderIndex(H1, ["Active"]);
          var iLB = findHeaderIndex(H1, ["LastModifiedBy"]);
          var iLD = findHeaderIndex(H1, ["LastModifiedDate"]);
          var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
          if (iA  >= 0) sh.getRange(existing.rowNumber, iA  + 1).setValue("NO");
          if (iLB >= 0) sh.getRange(existing.rowNumber, iLB + 1).setValue(caller);
          if (iLD >= 0) sh.getRange(existing.rowNumber, iLD + 1).setValue(stamp);
        } else {
          return jsonResponse({
            ok: false,
            error: "An Active promo already exists for " + month +
                   " (" + existing.Name + "). Toggle it off first or resend with Replace=true.",
            existingPromoId: existing.PromoID,
            existingName:    existing.Name
          });
        }
      }
    }

    var sheet  = getPromosSheet_();
    var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
                       .map(function(h){ return String(h || "").trim(); });
    var now = new Date();
    var stamp = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
    var promoId = generatePromoID_(now);
    var rowData = {
      "PromoID":          promoId,
      "Name":             name,
      "Description":      desc,
      "BillingMonth":     month,
      "Type":             type,
      "Amount":           Math.round(amount * 100) / 100,
      "Cap":              Math.round(cap * 100) / 100,
      "EligibleStatus":   elig,
      "Active":           active ? "YES" : "NO",
      "CreatedBy":        caller,
      "CreatedDate":      stamp,
      "LastModifiedBy":   caller,
      "LastModifiedDate": stamp
    };
    sheet.appendRow(headers.map(function(h){
      return rowData.hasOwnProperty(h) ? rowData[h] : "";
    }));
    return jsonResponse({ ok: true, success: true, message: "Promo created", PromoID: promoId });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "addpromo: " + ex.message });
  }
}

/**
 * POST { op:'updatepromo', PromoID, ...fields }
 * Updates any subset of editable fields. Re-enforces one-Active-per-month
 * if the promo is being switched to Active.
 */
function handleUpdatePromo(body) {
  try {
    ensurePromosHeaders_();
    var pid = String(body.PromoID || body.promoId || "").trim();
    if (!pid) return jsonResponse({ ok: false, error: "PromoID is required." });

    var sheet = getPromosSheet_();
    var data  = sheet.getDataRange().getValues();
    if (data.length < 2) return jsonResponse({ ok: false, error: "Promo not found." });
    var H = data[0].map(function(h){ return String(h || "").trim(); });
    var iId = findHeaderIndex(H, ["PromoID"]);
    if (iId < 0) return jsonResponse({ ok: false, error: "Promo schema missing PromoID column." });

    var rowIx = -1;
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][iId] || "").trim() === pid) { rowIx = i; break; }
    }
    if (rowIx === -1) return jsonResponse({ ok: false, error: "Promo not found: " + pid });

    var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");
    var caller = String(body.CallerEmail || body.callerEmail || "").trim();

    function setCol(col, value) {
      var idx = findHeaderIndex(H, [col]);
      if (idx >= 0) sheet.getRange(rowIx + 1, idx + 1).setValue(value);
    }

    if (body.Name        !== undefined) setCol("Name",        String(body.Name).trim());
    if (body.Description !== undefined) setCol("Description", String(body.Description).trim());
    if (body.BillingMonth!== undefined) setCol("BillingMonth", normalizeBillingMonth(body.BillingMonth));
    if (body.Type        !== undefined) {
      var t = String(body.Type).trim().toUpperCase();
      if (t !== "FIXED" && t !== "PERCENT") {
        return jsonResponse({ ok: false, error: "Type must be FIXED or PERCENT." });
      }
      setCol("Type", t);
    }
    if (body.Amount !== undefined) {
      var a = parseNumberSafe(body.Amount);
      if (a === null || a <= 0) return jsonResponse({ ok: false, error: "Amount must be greater than 0." });
      setCol("Amount", Math.round(a * 100) / 100);
    }
    if (body.Cap !== undefined) {
      var c = parseNumberSafe(body.Cap) || 0;
      setCol("Cap", Math.round(c * 100) / 100);
    }
    if (body.EligibleStatus !== undefined) setCol("EligibleStatus", String(body.EligibleStatus).trim());

    if (body.Active !== undefined) {
      var nowActive = String(body.Active).trim().toUpperCase() === "YES";
      if (nowActive) {
        // Re-enforce one-Active rule (excluding this row).
        var monthForCheck = body.BillingMonth !== undefined
          ? normalizeBillingMonth(body.BillingMonth)
          : normalizeBillingMonth(data[rowIx][findHeaderIndex(H, ["BillingMonth"])]);
        var conflict = getActivePromoForMonth_(monthForCheck);
        if (conflict && conflict.PromoID !== pid) {
          return jsonResponse({
            ok: false,
            error: "Another Active promo exists for " + monthForCheck + ": " + conflict.Name,
            conflictPromoId: conflict.PromoID
          });
        }
      }
      setCol("Active", nowActive ? "YES" : "NO");
    }

    setCol("LastModifiedBy",   caller);
    setCol("LastModifiedDate", stamp);

    return jsonResponse({ ok: true, success: true, message: "Promo updated", PromoID: pid });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "updatepromo: " + ex.message });
  }
}

function handleDeletePromo(body) {
  try {
    ensurePromosHeaders_();
    var pid = String(body.PromoID || body.promoId || "").trim();
    if (!pid) return jsonResponse({ ok: false, error: "PromoID is required." });

    var sheet = getPromosSheet_();
    var data  = sheet.getDataRange().getValues();
    if (data.length < 2) return jsonResponse({ ok: false, error: "Promo not found." });
    var H = data[0].map(function(h){ return String(h || "").trim(); });
    var iId = findHeaderIndex(H, ["PromoID"]);
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][iId] || "").trim() === pid) {
        sheet.deleteRow(i + 1);
        return jsonResponse({ ok: true, success: true, message: "Promo deleted", PromoID: pid });
      }
    }
    return jsonResponse({ ok: false, error: "Promo not found: " + pid });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "deletepromo: " + ex.message });
  }
}

/**
 * POST { op:'togglepromo', PromoID, Active }
 * Convenience for the UI's on/off switch — same constraints as updatepromo.
 */
function handleTogglePromo(body) {
  return handleUpdatePromo({
    PromoID:     body.PromoID || body.promoId,
    Active:      body.Active !== undefined ? body.Active : (body.active ? "YES" : "NO"),
    CallerEmail: body.CallerEmail || body.callerEmail
  });
}

/**
 * POST { op:'applypromobackfill', PromoID }
 * Walk all UNPAID/PARTIAL bills for the promo's BillingMonth, skip any that
 * already have a PromoApplied JSON, compute the discount, and update:
 *   Discounts += computed (preserving any pre-existing manual discount)
 *   TotalAmountDue = max(currentAmt + arrears + surcharges + installment - discounts - advances, 0)
 *   Balance = TotalAmountDue - AmountPaid (floored at 0)
 *   PromoApplied = JSON snapshot
 *   PromoDiscount = computed peso amount
 * Only applies to bills whose customer matches EligibleStatus. Returns a
 * report: { updated:[...], skipped:[...] }.
 */
function handleApplyPromoBackfill(body) {
  try {
    ensurePromosHeaders_();
    ensureBillingHeaders_();
    var pid = String(body.PromoID || body.promoId || "").trim();
    if (!pid) return jsonResponse({ ok: false, error: "PromoID is required." });

    // Load the promo row.
    var pSheet = getPromosSheet_();
    var pData  = pSheet.getDataRange().getValues();
    if (pData.length < 2) return jsonResponse({ ok: false, error: "Promo not found." });
    var pH = pData[0].map(function(h){ return String(h || "").trim(); });
    var iPId   = findHeaderIndex(pH, ["PromoID"]);
    var promo  = null;
    for (var pi = 1; pi < pData.length; pi++) {
      if (String(pData[pi][iPId] || "").trim() === pid) {
        var obj = rowToObject(pH, pData[pi]);
        promo = {
          PromoID:        String(obj.PromoID || "").trim(),
          Name:           String(obj.Name || "").trim(),
          BillingMonth:   normalizeBillingMonth(obj.BillingMonth),
          Type:           String(obj.Type || "FIXED").trim().toUpperCase(),
          Amount:         parseNumberSafe(obj.Amount) || 0,
          Cap:            parseNumberSafe(obj.Cap) || 0,
          EligibleStatus: String(obj.EligibleStatus || "Active").trim(),
          Active:         String(obj.Active || "NO").trim().toUpperCase() === "YES"
        };
        break;
      }
    }
    if (!promo)        return jsonResponse({ ok: false, error: "Promo not found: " + pid });
    if (!promo.Active) return jsonResponse({ ok: false, error: "Promo is not Active. Toggle it on before backfilling." });
    if (!promo.BillingMonth) return jsonResponse({ ok: false, error: "Promo missing BillingMonth." });

    var bSheet = getBillingSheet();
    var bData  = bSheet.getDataRange().getValues();
    if (bData.length < 2) {
      return jsonResponse({ ok: true, success: true, message: "No bills to scan.", updated: [], skipped: [] });
    }
    var bH = bData[0].map(function(h){ return String(h || "").trim(); });
    var iBId      = findHeaderIndex(bH, ["BillID"]);
    var iBAcct    = findHeaderIndex(bH, ["AccountNo"]);
    var iBMonth   = findHeaderIndex(bH, ["BillingMonth", "Billing Month"]);
    var iBCurrent = findHeaderIndex(bH, ["CurrentAmount"]);
    var iBArrears = findHeaderIndex(bH, ["Arrears"]);
    var iBSurch   = findHeaderIndex(bH, ["Surcharges"]);
    var iBInstall = findHeaderIndex(bH, ["Installment"]);
    var iBAdv     = findHeaderIndex(bH, ["Advances"]);
    var iBDisc    = findHeaderIndex(bH, ["Discounts"]);
    var iBTotal   = findHeaderIndex(bH, ["TotalAmountDue", "Total Amount Due"]);
    var iBPaid    = findHeaderIndex(bH, ["AmountPaid"]);
    var iBBal     = findHeaderIndex(bH, ["Balance"]);
    var iBStat    = findHeaderIndex(bH, ["PaymentStatus", "Payment Status"]);
    var iBPA      = findHeaderIndex(bH, ["PromoApplied"]);
    var iBPD      = findHeaderIndex(bH, ["PromoDiscount"]);

    if (iBPA < 0 || iBPD < 0) {
      return jsonResponse({ ok: false, error: "Billing sheet missing PromoApplied/PromoDiscount columns. Re-run a bill save to trigger ensureBillingHeaders_." });
    }

    var updated = [], skipped = [];
    var stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd HH:mm:ss");

    for (var i = 1; i < bData.length; i++) {
      var row     = bData[i];
      var rowMonth = normalizeBillingMonth(iBMonth >= 0 ? row[iBMonth] : "");
      if (rowMonth !== promo.BillingMonth) continue;

      var billId  = iBId   >= 0 ? String(row[iBId]   || "").trim() : "";
      var acct    = iBAcct >= 0 ? String(row[iBAcct] || "").trim() : "";
      var status  = iBStat >= 0 ? String(row[iBStat] || "").trim().toUpperCase() : "";

      // Skip terminal / non-target statuses.
      if (status === "PAID" || status === "ROLLED_INTO_BILL" || status === "CANCELLED" || status === "VOID") {
        skipped.push({ billId: billId, reason: "status:" + status });
        continue;
      }

      // Skip if already promo'd (idempotent).
      var existingPA = iBPA >= 0 ? String(row[iBPA] || "").trim() : "";
      if (existingPA) {
        skipped.push({ billId: billId, reason: "already-applied" });
        continue;
      }

      // Eligibility filter — match against current customer status.
      if (promo.EligibleStatus) {
        var cs = lookupCustomerStatus_(acct);
        if (cs && cs.toLowerCase() !== promo.EligibleStatus.toLowerCase()) {
          skipped.push({ billId: billId, reason: "status:" + cs });
          continue;
        }
      }

      var currentAmt = iBCurrent >= 0 ? (parseNumberSafe(row[iBCurrent]) || 0) : 0;
      var arrears    = iBArrears >= 0 ? (parseNumberSafe(row[iBArrears]) || 0) : 0;
      var surcharges = iBSurch   >= 0 ? (parseNumberSafe(row[iBSurch])   || 0) : 0;
      var install    = iBInstall >= 0 ? (parseNumberSafe(row[iBInstall]) || 0) : 0;
      var advances   = iBAdv     >= 0 ? (parseNumberSafe(row[iBAdv])     || 0) : 0;
      var discounts  = iBDisc    >= 0 ? (parseNumberSafe(row[iBDisc])    || 0) : 0;
      var amountPaid = iBPaid    >= 0 ? (parseNumberSafe(row[iBPaid])    || 0) : 0;

      // Promo applies ONLY to the current month's water charge — never to
      // Arrears, Surcharges, Installment, or other payables. existingDiscounts
      // subtracts so the promo + manual discount combined can't exceed the
      // current-month due.
      var waterSubtotal = Math.max(currentAmt, 0);
      var promoDisc = computePromoDiscountForBill_(promo, waterSubtotal, discounts);
      if (promoDisc <= 0) {
        skipped.push({ billId: billId, reason: "zero-discount" });
        continue;
      }

      var newDiscounts = Math.round((discounts + promoDisc) * 100) / 100;
      var newTotal     = Math.max(
        Math.round((currentAmt + arrears + surcharges + install - newDiscounts - advances) * 100) / 100,
        0
      );
      var newBalance   = Math.max(Math.round((newTotal - amountPaid) * 100) / 100, 0);

      if (iBDisc  >= 0) bSheet.getRange(i + 1, iBDisc  + 1).setValue(newDiscounts);
      if (iBTotal >= 0) bSheet.getRange(i + 1, iBTotal + 1).setValue(newTotal);
      if (iBBal   >= 0) bSheet.getRange(i + 1, iBBal   + 1).setValue(newBalance);
      bSheet.getRange(i + 1, iBPA + 1).setValue(JSON.stringify({
        promoId:          promo.PromoID,
        name:             promo.Name,
        type:             promo.Type,
        amount:           promo.Amount,
        cap:              promo.Cap,
        waterSubtotal:    waterSubtotal,
        computedDiscount: promoDisc,
        appliedAt:        stamp,
        source:           "backfill"
      }));
      bSheet.getRange(i + 1, iBPD + 1).setValue(promoDisc);

      updated.push({ billId: billId, accountNo: acct, promoDiscount: promoDisc });
    }

    return jsonResponse({
      ok: true,
      success: true,
      message: "Backfill complete: " + updated.length + " updated, " + skipped.length + " skipped",
      PromoID: pid,
      updated: updated,
      skipped: skipped
    });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "applypromobackfill: " + ex.message });
  }
}

/**
 * POST { op:'removepromofrombill', BillID }
 * Strip the promo discount from an already-generated bill.
 * Subtracts PromoDiscount from Discounts, clears PromoApplied and
 * PromoDiscount, then recalculates TotalAmountDue and Balance.
 * Use this when a promo was incorrectly applied to a bill (e.g. the
 * promo carried over from a prior month's bill via the adjustments API).
 */
function handleRemovePromoFromBill(body) {
  try {
    ensureBillingHeaders_();
    var billId = String(body.BillID || body.billId || "").trim();
    if (!billId) return jsonResponse({ ok: false, error: "BillID is required." });

    var sheet = getBillingSheet();
    var data  = sheet.getDataRange().getValues();
    if (data.length < 2) return jsonResponse({ ok: false, error: "No bills found." });
    var bH = data[0].map(function(h){ return String(h || "").trim(); });

    var iBillID        = findHeaderIndex(bH, ["BillID"]);
    var iDiscounts     = findHeaderIndex(bH, ["Discounts"]);
    var iPromoDiscount = findHeaderIndex(bH, ["PromoDiscount"]);
    var iPromoApplied  = findHeaderIndex(bH, ["PromoApplied"]);
    var iCurrentAmt    = findHeaderIndex(bH, ["CurrentAmount"]);
    var iArrears       = findHeaderIndex(bH, ["Arrears"]);
    var iSurcharges    = findHeaderIndex(bH, ["Surcharges"]);
    var iInstallment   = findHeaderIndex(bH, ["Installment"]);
    var iAdvances      = findHeaderIndex(bH, ["Advances"]);
    var iTotalAmt      = findHeaderIndex(bH, ["TotalAmountDue"]);
    var iAmountPaid    = findHeaderIndex(bH, ["AmountPaid"]);
    var iBalance       = findHeaderIndex(bH, ["Balance"]);
    var iPayStatus     = findHeaderIndex(bH, ["PaymentStatus"]);

    if (iBillID < 0)    return jsonResponse({ ok: false, error: "BillID column not found." });
    if (iDiscounts < 0) return jsonResponse({ ok: false, error: "Discounts column not found." });

    for (var i = 1; i < data.length; i++) {
      if (String(data[i][iBillID] || "").trim() !== billId) continue;

      var row          = data[i];
      var promoAmt     = iPromoDiscount >= 0 ? (parseNumberSafe(row[iPromoDiscount]) || 0) : 0;
      var rawDiscounts = iDiscounts     >= 0 ? (parseNumberSafe(row[iDiscounts])     || 0) : 0;

      if (promoAmt <= 0) {
        return jsonResponse({
          ok: false,
          error: "No promo discount found on this bill (PromoDiscount = 0). Nothing to remove.",
          BillID: billId
        });
      }

      var newDiscounts = Math.max(Math.round((rawDiscounts - promoAmt) * 100) / 100, 0);

      var currentAmt  = iCurrentAmt  >= 0 ? (parseNumberSafe(row[iCurrentAmt])  || 0) : 0;
      var arrears     = iArrears     >= 0 ? (parseNumberSafe(row[iArrears])     || 0) : 0;
      var surcharges  = iSurcharges  >= 0 ? (parseNumberSafe(row[iSurcharges])  || 0) : 0;
      var installment = iInstallment >= 0 ? (parseNumberSafe(row[iInstallment]) || 0) : 0;
      var advances    = iAdvances    >= 0 ? (parseNumberSafe(row[iAdvances])    || 0) : 0;
      var amountPaid  = iAmountPaid  >= 0 ? (parseNumberSafe(row[iAmountPaid])  || 0) : 0;

      var newTotal   = Math.max(
        Math.round((currentAmt + arrears + surcharges + installment - newDiscounts - advances) * 100) / 100,
        0
      );
      var newBalance = Math.max(Math.round((newTotal - amountPaid) * 100) / 100, 0);

      var sheetRow = sheet.getRange(i + 1, 1, 1, sheet.getLastColumn());
      var rowVals  = sheetRow.getValues()[0];

      rowVals[iDiscounts]     = newDiscounts;
      rowVals[iPromoDiscount] = 0;
      if (iPromoApplied >= 0) rowVals[iPromoApplied] = "";
      if (iTotalAmt    >= 0) rowVals[iTotalAmt]    = newTotal;
      if (iBalance     >= 0) rowVals[iBalance]      = newBalance;
      if (iPayStatus   >= 0 && amountPaid <= 0) rowVals[iPayStatus] = "UNPAID";

      sheetRow.setValues([rowVals]);

      return jsonResponse({
        ok: true, success: true,
        message:         "Promo discount removed from bill " + billId,
        BillID:          billId,
        promoRemoved:    promoAmt,
        newDiscounts:    newDiscounts,
        newTotalAmountDue: newTotal,
        newBalance:      newBalance
      });
    }

    return jsonResponse({ ok: false, error: "Bill not found: " + billId });
  } catch (ex) {
    return jsonResponse({ ok: false, error: "removepromofrombill: " + ex.message });
  }
}
