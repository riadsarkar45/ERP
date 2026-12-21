import express from "express";
import { getAllOrders, getFilterOptions } from "../controllers/orders/getOrders";
import { dashboardController } from "../controllers/dashboard/dashboard";
import { getOrderSummaryByStyle } from "../controllers/orders/styleWiseOrder";
import { allAudits } from "../controllers/audit/allAudits";
import { getAllJobs } from "../controllers/jobs/allJobs";
import { getGlanceFilterOptions, styleRequirements } from "../controllers/newStyleRequirements/styleReqs";
import { deliveryDetail } from "../controllers/deliveries/fetchDeliveries";
import { apiLimiter } from "../middleware/rateLimiter/apiLimiter";
import { getDeliveryData } from "../controllers/deliveries/getDeliveryData";
import { deleteChallanFromDelivery } from "../controllers/deliveries/deleteDelivery";
import { GlanceReport } from "../controllers/Glance/atGlanceReport";
import { challanMovement, challanMovementByChallanNo, deliveryMonth } from "../controllers/movements/challanMovement";
import { getJobNumbers, managementReport } from "../controllers/mis/managementReport";
import { misDetailView, misDetailViewByJobNo } from "../controllers/mis/misDetail";
import { styleReconciliation } from "../controllers/newStyleRequirements/styleReconciliation";
import { searchChallans } from "../controllers/movements/searchChallan";
import { responseTimeMonitor } from "../controllers/responseTime/responseTime";
import { hourlyChallanReport } from "../controllers/users/hrlyChallanReport";
import { hourlyDeliveryMovement } from "../controllers/users/hrlyDeliveryReport";
import { factoriesWithTotalWorkOrderQty } from "../controllers/orders/factoriesWorkOrderTotal";
import { getDeliveryTotals } from "../controllers/deliveries/allDeliveryTotals";
import { yarnStock, ydStock } from "../controllers/yarnStock/yarnStock";
import { pendingWorkOrders } from "../controllers/orders/pendingWorkOrder";
import { generateKnittingPdfWorkOrder } from "../controllers/orders/pdfWorkOrder";
import { allUsers, getResponsibleUsers } from "../controllers/users/allUser";
import { requestedData, requestedDebitNotes } from "../controllers/orders/requestedData";
import { downloadChallan, prepareToGenerate } from "../controllers/deliveries/generatePdfChallan";
import { balanceGlanceReport } from "../controllers/Glance/balanceGlanceReport";
import { partyData, partyViewData } from "../controllers/partyViewData/partyViewData";
import { authenticate, authorize } from "../middleware/Authenticate.middleware";
import { getHighLossJobs } from "../controllers/newStyleRequirements/jobLossReport";
import { hourlyWorkOrder } from "../controllers/users/hrlyNewWorkOrder";
import { hourlyBooking } from "../controllers/users/hrlyNewBooking";
import { deliveryClosing } from "../controllers/orders/deliveryClosings";
import { getProductionDataController } from "../controllers/production/productiondata";
import { departmentWiseProduction } from "../controllers/production/dept.wise.production";
import { getYarnPurchaseData } from "../controllers/yarns/get.yarn.purchase.data";
import { movementChallans } from "../controllers/yarns/movement.challans";
import { getDataSetsObjectKeys, getSelectedRowsData } from "../controllers/report.studio/report.studio";
import { joinDeliveries } from "../controllers/deliveries/joinDeliveries";
import { getAvailableMonths } from "../helpers/uploadStyleReqData/upload.factory.stock.comparison";
import { getContractJob } from "../controllers/contractualJob/searchContractJob";
import { getContractualJobs } from "../controllers/contractualJob/getContractJob";
import { createDebitNote, deleteDebitNote, getDebitNote, listDebitNotes, } from "../controllers/debit-note/debitNotes";
import { downloadDebitNote } from "../controllers/debit-note/downloadDebitNote";
import { getProcessTypes } from "../controllers/contractualJob/addProcessTypes";
import { deleteContractualJobs } from "../controllers/contractualJob/deleteContract";
import { assetItems } from "../controllers/fix-assets/asset.items";
import { cancelWorkOrder, getWorkOrderForCancellation } from "../controllers/orders/cancel.work.order/cancel.work.order";
import { searchJobForWorkOrder } from "../controllers/orders/searchJobForWorkOrder/search";
import { getFactoryPivotData, partyWiseStock } from "../controllers/partyViewData/partyWiseStock";
import { quarterlyDetail, quarterlyMonths, quarterlySummary } from "../controllers/quaterly.balances/quaterlyBalance";
import { verifyChallanQty } from "../controllers/movements/verify.challan.qty";
import { stockStatus, yarnStockTable } from "../controllers/yarns/stock.status";
import { getLotsAndYarnCounts } from "../controllers/yarns/get.lots.for.work.order";
import { getStyles } from "../controllers/style-costing/getStyles";
import { savedPettyCash } from "../controllers/pettyCash/getSavedPettyCash";
import { getMonthlyExpenses } from "../controllers/monthly.expenses/get.expenses";
import { getSavedRecords } from "../controllers/nedlesRecord/savedRecords";
import { getProfitLoss } from "../controllers/profit.loss/profit.loss";
// import { getLotsAndYarnCounts } from "../controllers/yarns/get.lots.for.work.order";

const getRouters = express.Router();

console.log("getRouters loaded");

getRouters.get(
  "/work-order/:orderType",

  authenticate,

  authorize(
    "workOrders",
    (req): string => {
      const permissionMap: Record<string, string> = {
        knittingOrder: "knittingOrder",
        yarnDyeingOrder: "yarnDyeingOrder",
        dyeingOrder: "dyeingOrder",
        aopOrder: "aopOrder",
      };

      const orderType = req.params.orderType;
      const normalizedOrderType = Array.isArray(orderType) ? orderType[0] : orderType;

      return normalizedOrderType ? permissionMap[normalizedOrderType] ?? "workOrders" : "workOrders";
    }
  ),

  responseTimeMonitor,
  apiLimiter,
  getAllOrders
);
getRouters.get("/dashboard-detail", responseTimeMonitor, apiLimiter, authenticate, dashboardController);

getRouters.get("/style-requirement", responseTimeMonitor, apiLimiter, authenticate, getOrderSummaryByStyle);

getRouters.get("/audits", responseTimeMonitor, apiLimiter, authenticate, allAudits);

getRouters.get("/jobs", responseTimeMonitor, apiLimiter, authenticate, getAllJobs);

getRouters.get(
  "/styles",
  responseTimeMonitor,
  apiLimiter,
  authenticate,

  authorize(
    "styleRequirements",
    (req) => {
      const recon = req.query.reconciliation === "true";

      return recon
        ? "reconciliation"
        : "bookingView";
    }
  ),

  styleRequirements
);

getRouters.get("/styles/:jobNo", responseTimeMonitor, apiLimiter, authenticate, styleRequirements);

getRouters.get("/deliveries/:orderType", responseTimeMonitor, apiLimiter, authenticate, authorize("workOrders", ["workOrderDeliveries"]), deliveryDetail);

getRouters.delete("/delete-delivery/:deliveryId", responseTimeMonitor, apiLimiter, authenticate, authorize("workOrders", ["workOrderDeliveries"]), deleteChallanFromDelivery)

getRouters.get("/glance-report", responseTimeMonitor, apiLimiter, authenticate, GlanceReport);

getRouters.get("/party-view-report/:factoryName", responseTimeMonitor, apiLimiter, partyViewData);

getRouters.get("/management-view/job-numbers", responseTimeMonitor, apiLimiter, getJobNumbers);
// specific route FIRST
getRouters.get("/management-view/:orderType", responseTimeMonitor, apiLimiter, authenticate, authorize(
  "mis",
  (req): string => {
    const permissionMap: Record<string, string> = {
      knittingOrder: "knittingOrder",
      yarnDyeingOrder: "yarnDyeingOrder",
      dyeingOrder: "dyeingOrder",
      aopOrder: "aopOrder",
    };

    const orderType = req.params.orderType;
    const normalizedOrderType = Array.isArray(orderType) ? orderType[0] : orderType;

    return normalizedOrderType ? permissionMap[normalizedOrderType] ?? "mis" : "mis";
  }), managementReport);   // dynamic route AFTER

getRouters.get("/detail-party-report/:factoryName/:orderType", responseTimeMonitor, apiLimiter, partyData);

getRouters.get("/glance-report/:factoryName/:orderType", responseTimeMonitor, partyData);

getRouters.get("/management-view", responseTimeMonitor, partyData);

getRouters.get(
  "/challan-movement/:orderType/",
  responseTimeMonitor,
  authenticate,

  authorize(
    "movementBilling",
    (req): string => {
      const permissionMap: Record<string, string> = {
        knittingOrder: "knittingOrder",
        yarnDyeingOrder: "yarnDyeingOrder",
        dyeingOrder: "dyeingOrder",
        aopOrder: "aopOrder",
      };

      const orderType = req.params.orderType;

      const normalizedOrderType = Array.isArray(orderType)
        ? orderType[0]
        : orderType;

      return normalizedOrderType
        ? permissionMap[normalizedOrderType] ?? "__INVALID_PERMISSION__"
        : "__INVALID_PERMISSION__";
    }
  ),

  challanMovement
);

getRouters.get("/challan-movement/:orderType/:noOrderType", responseTimeMonitor, challanMovement);

getRouters.get("/work-order/:orderType/filter-options/:column", responseTimeMonitor, getFilterOptions);

getRouters.get("/glance/filter-options/:columnName", responseTimeMonitor, getGlanceFilterOptions);

getRouters.get("/glance/:jobNo", responseTimeMonitor, styleRequirements);

getRouters.get("/mis/glance/detail/:columnName/:jobNo", responseTimeMonitor, misDetailView);

getRouters.get("/glance/:jobNo/trailing-data", responseTimeMonitor, styleReconciliation);

getRouters.get("/:orderType/challan/search", responseTimeMonitor, authenticate, searchChallans);

getRouters.get("/:orderType/:noOrderType/challan/search", responseTimeMonitor, searchChallans);

getRouters.get("/reports/hourly-challan", responseTimeMonitor, authenticate, authorize("dashboard", ["hourlyChallanActivity"]), hourlyChallanReport);

getRouters.get("/reports/daily-delivery", responseTimeMonitor, hourlyDeliveryMovement);

getRouters.get("/factories/workOrder/totals/:jobNo/:orderType", responseTimeMonitor, factoriesWithTotalWorkOrderQty);

getRouters.get("/delivery/type/total/:orderType", responseTimeMonitor, getDeliveryTotals);

getRouters.get("/total/yarn-stock", responseTimeMonitor, authenticate, yarnStock);

getRouters.get("/total/yd-stock", responseTimeMonitor, ydStock);

getRouters.get("/total/yarn-work-order", responseTimeMonitor, yarnStock);

getRouters.get("/total/yarn-work-order", responseTimeMonitor, yarnStock);

getRouters.get("/pending/work-order/:orderType", responseTimeMonitor, authenticate, pendingWorkOrders);

getRouters.get("/requested/work-order/:orderType", responseTimeMonitor, authenticate, pendingWorkOrders);

getRouters.get("/generate-pdf-work-order/:id", responseTimeMonitor, authenticate, generateKnittingPdfWorkOrder);

getRouters.get("/all-users", responseTimeMonitor, authenticate, authorize("userManagement", [
  "setUserPermission"
]), allUsers);

getRouters.get("/all-users/:userId", responseTimeMonitor, authenticate, authorize(
  "userManagement",
  ["setUserPermission"]
), allUsers);

getRouters.get("/requested-work-data/:orderType", responseTimeMonitor, authenticate, requestedData);

getRouters.get("/prepare-to-download/:userId", responseTimeMonitor, authenticate, prepareToGenerate);

getRouters.get("/challan/download/:userId", responseTimeMonitor, authenticate, downloadChallan);

getRouters.get("/balance/sheet", responseTimeMonitor, authenticate, authorize("styleRequirements", [
  "balanceSheet"
]), balanceGlanceReport);

getRouters.get('/job-wise-mis-view/:jobNo/:orderType', misDetailViewByJobNo);

getRouters.get('/detail-challan-view/:orderType/:challanNo/:jobNo', challanMovementByChallanNo);

getRouters.get('/high-loss-job', authenticate, authorize("workOrders", ["workOrderAnalysis"]), getHighLossJobs);

getRouters.get('/hourly-work-order', authenticate, authorize("dashboard", [
  "hourlyWorkOrderActivity"
]), hourlyWorkOrder);

getRouters.get('/hourly-booking', authenticate, authorize("dashboard", ["hourlyBookingActivity"]), hourlyBooking);

getRouters.get('/delivery-closed-job/:jobNo', deliveryClosing);

getRouters.get('/production-data', getProductionDataController);

getRouters.get('/department-production-data/:dept', departmentWiseProduction);

getRouters.get('/delivery-month', deliveryMonth);

getRouters.get('/yarn-purchase-data', getYarnPurchaseData);

getRouters.get('/yarn-purchase-data/:piNo', getYarnPurchaseData);

getRouters.get('/spinning-movement-challan', movementChallans);

getRouters.get('/objects-report-studio', getDataSetsObjectKeys);

getRouters.get('/selected-fields-data', getSelectedRowsData);

getRouters.get('/get-join-deliveries/:jobNo', joinDeliveries)

getRouters.get("/get-available-months", authenticate, getAvailableMonths);


getRouters.get("/get-contractual-job", getContractJob);

getRouters.get("/get-contractual-job-summary/:workingStation", responseTimeMonitor, authenticate, getContractualJobs);

getRouters.get("/all-responsible-users/:section/:responsibleType", getResponsibleUsers);

getRouters.get("/petty-cash", authenticate, savedPettyCash)

// getRouters.get("/debit-notes", listDebitNotes);
getRouters.get("/debit-notes/:id", authenticate, getDebitNote);
getRouters.delete("/debit-notes/:id", authenticate, deleteDebitNote);
getRouters.post("/debit-notes", authenticate, createDebitNote);
getRouters.get("/debit-notes", authenticate, listDebitNotes);

getRouters.get(
  "/requested-debit-notes",
  responseTimeMonitor,
  authenticate,
  requestedDebitNotes
);

getRouters.get("/debit-note/:id/download", authenticate, downloadDebitNote);

getRouters.get("/get-all-processes", authenticate, getProcessTypes);

getRouters.delete("/delete-contractual-job/:jobId", responseTimeMonitor, authenticate, deleteContractualJobs)

getRouters.get("/asset-items/:workingStation", responseTimeMonitor, authenticate, assetItems);

getRouters.get("/work-order-for-cancellation/:jobNo/:orderType", responseTimeMonitor, authenticate, getWorkOrderForCancellation);

getRouters.put("/cancel-work-order/:workOrderId", responseTimeMonitor, authenticate, cancelWorkOrder);

getRouters.get(
  "/search-job-for-work-order",
  responseTimeMonitor,
  authenticate,
  searchJobForWorkOrder
);


getRouters.get("/mis-party-stock/factory-pivot-data", getFactoryPivotData);

getRouters.get(
  "/mis-party-stock/:orderType",
  responseTimeMonitor,
  partyWiseStock
);
getRouters.get(
  "/movement/:orderType/:deliveryStatus", responseTimeMonitor, authenticate, authorize("factoryChallanVerificationQcReceive", [
    "verifyChallanQty"
  ]),
  challanMovement
);

getRouters.get(
  "/lots-work-orders/:orderType", responseTimeMonitor, authenticate,
  getLotsAndYarnCounts 
);
getRouters.get(
  "/yarn-stock", responseTimeMonitor,
  stockStatus
);

getRouters.get('/yarn-stock/table', yarnStockTable)


getRouters.get('/submitted-costing-detail/:costingType', getStyles) // list
getRouters.get('/submitted-costing-detail/:costingType/:id', getStyles) // single

getRouters.get("/quarterly-balance/:orderType/months", quarterlyMonths);
getRouters.get("/quarterly-balance/:orderType/summary", quarterlySummary);
getRouters.get("/quarterly-balance/:orderType/detail", quarterlyDetail);

getRouters.get("/get-monthly-expenses", getMonthlyExpenses)

getRouters.get("/get-saved-records", getSavedRecords)

getRouters.get("/profit-loss", authenticate, getProfitLoss);
export default getRouters;