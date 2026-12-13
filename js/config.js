// Deployment settings. Edit this file once, after the IT admin registers the app in Entra ID.
// Until clientId is filled in, the app runs in "local demo" mode: everything stays in this browser only.
window.APP_CONFIG = {
  // Entra ID (Azure AD) app registration: Application (client) ID and Directory (tenant) ID
  clientId: "91705a7f-5310-4780-b719-9bac9ae8819d",
  tenantId: "6dace53b-a68f-4c10-b648-6a394bc5fd57",

  // Where trips are stored.
  //  "onedrive"   : the signed-in user's own OneDrive, under rootFolder (same as today's practice)
  //  "sharepoint" : a SharePoint document library; set driveId (see README) and rootFolder
  storage: "onedrive",
  driveId: "",
  rootFolder: "Travel Expenses",

  // Azure AI Document Intelligence (free tier F0) for reading photographed receipts.
  // Endpoint of the resource, e.g. "https://<name>.cognitiveservices.azure.com". Empty = on-device OCR only.
  // Sign-in is with the user's Microsoft 365 account (no key in the app); see README.
  azureOcrEndpoint: "https://ama-receipts.cognitiveservices.azure.com",

  // Accounting: these addresses (a group or people) get read access to a trip folder when it is submitted.
  accountingEmails: [],

  // Defaults for new trips
  department: "AMA",
  defaultRates: { USD: 3.0, EUR: 3.48, NIS: 1 }
};
