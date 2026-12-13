// Deployment settings. Edit this file once, after the IT admin registers the app in Entra ID.
// Until clientId is filled in, the app runs in "local demo" mode: everything stays in this browser only.
window.APP_CONFIG = {
  // Entra ID (Azure AD) app registration: Application (client) ID and Directory (tenant) ID
  clientId: "",
  tenantId: "",

  // Where trips are stored.
  //  "onedrive"   : the signed-in user's own OneDrive, under rootFolder (same as today's practice)
  //  "sharepoint" : a SharePoint document library; set driveId (see README) and rootFolder
  storage: "onedrive",
  driveId: "",
  rootFolder: "Travel Expenses",

  // Accounting: these addresses (a group or people) get read access to a trip folder when it is submitted.
  accountingEmails: [],

  // Defaults for new trips
  department: "AMA",
  defaultRates: { USD: 3.0, EUR: 3.48, NIS: 1 }
};
