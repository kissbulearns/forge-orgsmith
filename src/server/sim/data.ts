import { to18 } from '../sf/ids';

/**
 * Invented demo data for the Salesforce simulator. Every company, person, object and value here is
 * made up. Nothing refers to a real organisation.
 */

export interface SimOrg {
  key: string;
  kind: 'prod' | 'sandbox';
  orgId: string;
  name: string;
  customer: string;
  sandboxName?: string;
  prodKey?: string;
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  token: string;
  /** path -> content (metadata format) */
  files: Record<string, string>;
  /** "Type:FullName" -> properties */
  props: Record<string, { createdBy: string; createdDate: string; modifiedBy: string; modifiedDate: string; id: string }>;
  audit: { Id: string; CreatedDate: string; CreatedBy: { Name: string }; Action: string; Section: string; Display: string }[];
  sandboxes?: { SandboxName: string; SandboxOrganization: string; Status: string; EndDate: string }[];
  /** Allows SandboxProcess queries (false simulates a production user without the permission). */
  canReadSandboxes: boolean;
}

const id15 = (seed: string): string => {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 12; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    out += chars[h % chars.length];
  }
  return out;
};
export const orgId = (seed: string): string => to18(`00D${id15(seed)}`);
const recId = (prefix: string, seed: string): string => to18(`${prefix}${id15(seed).slice(0, 12)}`);

export const PEOPLE = ['Dana Ortiz', 'Mika Laine', 'Jonas Berg', 'Ana Ruiz', 'Tom Okafor', 'Integration User'];

const NS = 'http://soap.sforce.com/2006/04/metadata';
const xml = (root: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="${NS}">\n${body}</${root}>\n`;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const picklist = (name: string, label: string, values: string[], extra = '') => `    <fields>
        <fullName>${name}</fullName>
${extra}        <label>${label}</label>
        <required>false</required>
        <trackHistory>false</trackHistory>
        <type>Picklist</type>
        <valueSet>
            <restricted>true</restricted>
            <valueSetDefinition>
                <sorted>false</sorted>
${values.map((v) => `                <value>\n                    <fullName>${v}</fullName>\n                    <default>false</default>\n                    <label>${v}</label>\n                </value>\n`).join('')}            </valueSetDefinition>
        </valueSet>
    </fields>
`;
const field = (name: string, label: string, type: string, extra = '', desc?: string) => `    <fields>
        <fullName>${name}</fullName>
${desc ? `        <description>${esc(desc)}</description>\n` : ''}${extra}        <label>${label}</label>
${type === 'Checkbox' ? '' : '        <required>false</required>\n'}        <trackHistory>false</trackHistory>
        <type>${type}</type>
    </fields>
`;
const vr = (name: string, formula: string, msg: string, field?: string, active = true) => `    <validationRules>
        <fullName>${name}</fullName>
        <active>${active}</active>
        <errorConditionFormula>${esc(formula)}</errorConditionFormula>
${field ? `        <errorDisplayField>${field}</errorDisplayField>\n` : ''}        <errorMessage>${esc(msg)}</errorMessage>
    </validationRules>
`;
const recordType = (name: string, label: string, picks: Record<string, string[]>) => `    <recordTypes>
        <fullName>${name}</fullName>
        <active>true</active>
        <label>${label}</label>
${Object.entries(picks)
  .map(([f, vs]) => `        <picklistValues>\n            <picklist>${f}</picklist>\n${vs.map((v) => `            <values>\n                <fullName>${v}</fullName>\n                <default>false</default>\n            </values>\n`).join('')}        </picklistValues>\n`)
  .join('')}    </recordTypes>
`;
const objectFile = (label: string, plural: string, body: string, custom: boolean) =>
  xml('CustomObject', `${body}${custom ? `    <deploymentStatus>Deployed</deploymentStatus>\n    <label>${label}</label>\n    <nameField>\n        <label>${label} Name</label>\n        <type>Text</type>\n    </nameField>\n    <pluralLabel>${plural}</pluralLabel>\n    <sharingModel>ReadWrite</sharingModel>\n` : '    <enableHistory>false</enableHistory>\n'}`);

const meta = (type: string) => xml(type, '    <apiVersion>60.0</apiVersion>\n    <status>Active</status>\n');

function apexFiles(files: Record<string, string>, name: string, body: string, trigger = false): void {
  const p = trigger ? `triggers/${name}.trigger` : `classes/${name}.cls`;
  files[p] = body;
  files[`${p}-meta.xml`] = meta(trigger ? 'ApexTrigger' : 'ApexClass');
}

const OPP_HANDLER_V1 = `public class OpportunityTriggerHandler {
    // NGLSUP-1042: apply discount approval rules on update
    public static void afterUpdate(List<Opportunity> opps, Map<Id, Opportunity> oldMap) {
        List<Discount_Approval__c> approvals = new List<Discount_Approval__c>();
        for (Opportunity opp : opps) {
            Account acc = [SELECT Id, Customer_Tier__c, Region__c FROM Account WHERE Id = :opp.AccountId];
            if (opp.Discount__c > 15 && acc.Customer_Tier__c != 'Gold') {
                Discount_Approval__c a = new Discount_Approval__c();
                a.Opportunity__c = opp.Id;
                a.Approver__c = '0055g00000AbCdEAAV';
                a.Status__c = 'Pending';
                insert a;
            }
            System.debug('Checked opportunity ' + opp.Id);
        }
    }

    public static void beforeInsert(List<Opportunity> opps) {
        for (Opportunity opp : opps) {
            if (opp.Discount__c == null) {
                opp.Discount__c = 0;
            }
        }
    }

    public static Decimal maxDiscount(String tier) {
        try {
            return DiscountCalculator.maxFor(tier);
        } catch (Exception e) {
        }
        return 0;
    }
}
`;

export const OPP_HANDLER_FIXED = `public with sharing class OpportunityTriggerHandler {
    // NGLSUP-1042: apply discount approval rules on update
    public static void afterUpdate(List<Opportunity> opps, Map<Id, Opportunity> oldMap) {
        Set<Id> accountIds = new Set<Id>();
        for (Opportunity opp : opps) {
            accountIds.add(opp.AccountId);
        }
        Map<Id, Account> accounts = new Map<Id, Account>([SELECT Id, Customer_Tier__c, Region__c FROM Account WHERE Id IN :accountIds]);
        Id approverId = DiscountCalculator.approverFor('Discount');
        List<Discount_Approval__c> approvals = new List<Discount_Approval__c>();
        for (Opportunity opp : opps) {
            Account acc = accounts.get(opp.AccountId);
            if (acc != null && opp.Discount__c > 15 && acc.Customer_Tier__c != 'Gold') {
                approvals.add(new Discount_Approval__c(Opportunity__c = opp.Id, Approver__c = approverId, Status__c = 'Pending'));
            }
        }
        if (!approvals.isEmpty()) {
            insert approvals;
        }
    }

    public static void beforeInsert(List<Opportunity> opps) {
        for (Opportunity opp : opps) {
            if (opp.Discount__c == null) {
                opp.Discount__c = 0;
            }
        }
    }

    public static Decimal maxDiscount(String tier) {
        try {
            return DiscountCalculator.maxFor(tier);
        } catch (Exception e) {
            // Unknown tier or missing configuration: no discount is allowed.
            return 0;
        }
    }
}
`;

function baseOrg(variant: number, sandbox: boolean): Record<string, string> {
  const f: Record<string, string> = {};
  const regions = ['North', 'South', 'East', 'West'];
  const tiers = ['Gold', 'Silver', 'Bronze'];
  f['objects/Account.object'] = objectFile(
    'Account',
    'Accounts',
    picklist('Region__c', 'Region', regions, '        <description>Sales region used for routing and reporting.</description>\n') +
      picklist('Customer_Tier__c', 'Customer Tier', tiers) +
      field('Credit_Limit__c', 'Credit Limit', 'Currency', '        <precision>16</precision>\n        <scale>2</scale>\n', 'Approved credit limit in company currency.') +
      field('Delivery_Zone__c', 'Delivery Zone', 'Lookup', '        <deleteConstraint>SetNull</deleteConstraint>\n        <referenceTo>Delivery_Zone__c</referenceTo>\n        <relationshipLabel>Accounts</relationshipLabel>\n        <relationshipName>Accounts</relationshipName>\n') +
      field('Customer_Since__c', 'Customer Since', 'Date') +
      recordType('Business_Customer', 'Business Customer', { Region__c: regions, Customer_Tier__c: tiers }) +
      vr('Credit_Limit_Not_Negative', 'Credit_Limit__c < 0', 'Credit limit cannot be negative.', 'Credit_Limit__c'),
    false,
  );
  const windows = ['Morning', 'Afternoon'];
  f['objects/Order.object'] = objectFile(
    'Order',
    'Orders',
    picklist('Delivery_Window__c', 'Delivery Window', windows, '        <description>Preferred delivery time slot.</description>\n        <inlineHelpText>When the customer wants the delivery.</inlineHelpText>\n') +
      field('Requested_Date__c', 'Requested Date', 'Date', '', 'Date the customer asked for delivery.') +
      field('Rush_Order__c', 'Rush Order', 'Checkbox', '        <defaultValue>false</defaultValue>\n') +
      field('Region__c', 'Region', 'Text', '        <formula>TEXT(Account.Region__c)</formula>\n        <formulaTreatBlanksAs>BlankAsZero</formulaTreatBlanksAs>\n        <length>40</length>\n') +
      field('Carrier_Reference__c', 'Carrier Reference', 'Text', '        <length>60</length>\n') +
      (sandbox && variant === 0 ? field('Carrier__c', 'Carrier', 'Text', '        <length>80</length>\n', 'Carrier chosen for the delivery (NGLIMP-311).') : '') +
      recordType('Standard_Order', 'Standard Order', { Delivery_Window__c: windows }) +
      vr('Requested_Date_In_Future', 'AND(ISCHANGED(Requested_Date__c), Requested_Date__c < TODAY())', 'The requested date must be today or later.', 'Requested_Date__c') +
      vr('Rush_Needs_Window', 'AND(Rush_Order__c, ISBLANK(TEXT(Delivery_Window__c)))', 'A rush order needs a delivery window.', 'Delivery_Window__c', variant !== 2),
    false,
  );
  f['objects/Opportunity.object'] = objectFile(
    'Opportunity',
    'Opportunities',
    field('Discount__c', 'Discount', 'Percent', '        <precision>5</precision>\n        <scale>2</scale>\n', 'Discount offered on the opportunity.') +
      picklist('Approval_Status__c', 'Approval Status', ['Not Needed', 'Pending', 'Approved', 'Rejected']) +
      vr('Discount_Max_30', `AND(Discount__c > 0.30, $Profile.Name <> "System Administrator")`, 'Discounts above 30% need a manager.', 'Discount__c'),
    false,
  );
  f['objects/Discount_Approval__c.object'] = objectFile(
    'Discount Approval',
    'Discount Approvals',
    field('Opportunity__c', 'Opportunity', 'Lookup', '        <deleteConstraint>SetNull</deleteConstraint>\n        <referenceTo>Opportunity</referenceTo>\n        <relationshipName>Discount_Approvals</relationshipName>\n') +
      field('Approver__c', 'Approver', 'Lookup', '        <deleteConstraint>SetNull</deleteConstraint>\n        <referenceTo>User</referenceTo>\n        <relationshipName>Discount_Approvals</relationshipName>\n') +
      picklist('Status__c', 'Status', ['Pending', 'Approved', 'Rejected']),
    true,
  );
  f['objects/Delivery_Zone__c.object'] = objectFile('Delivery Zone', 'Delivery Zones', field('Zone_Code__c', 'Zone Code', 'Text', '        <length>10</length>\n') + field('Surcharge__c', 'Surcharge', 'Currency', '        <precision>10</precision>\n        <scale>2</scale>\n'), true);
  f['objects/Work_Order__c.object'] = objectFile('Work Order', 'Work Orders', field('Order__c', 'Order', 'Lookup', '        <deleteConstraint>SetNull</deleteConstraint>\n        <referenceTo>Order</referenceTo>\n        <relationshipName>Work_Orders</relationshipName>\n') + picklist('Stage__c', 'Stage', ['New', 'Scheduled', 'Done']), true);

  apexFiles(f, 'OpportunityTriggerHandler', OPP_HANDLER_V1);
  apexFiles(f, 'OpportunityTrigger', `trigger OpportunityTrigger on Opportunity (before insert, after update) {\n    if (Trigger.isBefore && Trigger.isInsert) {\n        OpportunityTriggerHandler.beforeInsert(Trigger.new);\n    }\n    if (Trigger.isAfter && Trigger.isUpdate) {\n        OpportunityTriggerHandler.afterUpdate(Trigger.new, Trigger.oldMap);\n    }\n}\n`, true);
  apexFiles(
    f,
    'DiscountCalculator',
    `public with sharing class DiscountCalculator {\n    private static final Map<String, Decimal> MAX_BY_TIER = new Map<String, Decimal>{ 'Gold' => 30, 'Silver' => 20, 'Bronze' => 10 };\n\n    public static Decimal maxFor(String tier) {\n        Decimal d = MAX_BY_TIER.get(tier);\n        return d == null ? 0 : d;\n    }\n\n    public static Id approverFor(String queueName) {\n        List<Group> queues = [SELECT Id FROM Group WHERE Type = 'Queue' AND DeveloperName = :queueName LIMIT 1];\n        return queues.isEmpty() ? null : queues[0].Id;\n    }\n}\n`,
  );
  apexFiles(f, 'DiscountCalculatorTest', `@isTest\nprivate class DiscountCalculatorTest {\n    @isTest\n    static void goldHasThirty() {\n        System.assertEquals(30, DiscountCalculator.maxFor('Gold'));\n    }\n}\n`);
  apexFiles(f, 'OpportunityTriggerHandlerTest', `@isTest\nprivate class OpportunityTriggerHandlerTest {\n    @isTest\n    static void runsWithoutError() {\n        Account a = new Account(Name = 'Test');\n        insert a;\n        Opportunity o = new Opportunity(Name = 'T', AccountId = a.Id, StageName = 'Prospecting', CloseDate = Date.today());\n        insert o;\n        o.Discount__c = 20;\n        update o;\n    }\n}\n`);
  apexFiles(
    f,
    'AccountRegionService',
    `public without sharing class AccountRegionService {\n    // NGLSUP-988: region must follow the delivery zone\n    public static void syncRegion(List<Account> accounts) {\n        Set<Id> zoneIds = new Set<Id>();\n        for (Account a : accounts) {\n            zoneIds.add(a.Delivery_Zone__c);\n        }\n        Map<Id, Delivery_Zone__c> zones = new Map<Id, Delivery_Zone__c>([SELECT Id, Zone_Code__c FROM Delivery_Zone__c WHERE Id IN :zoneIds]);\n        for (Account a : accounts) {\n            Delivery_Zone__c z = zones.get(a.Delivery_Zone__c);\n            if (z != null && z.Zone_Code__c != null) {\n                a.Region__c = z.Zone_Code__c.startsWith('N') ? 'North' : 'South';\n            }\n        }\n    }\n}\n`,
  );
  apexFiles(f, 'AccountTrigger', `trigger AccountTrigger on Account (before insert, before update) {\n    AccountRegionService.syncRegion(Trigger.new);\n}\n`, true);
  if (variant !== 1) apexFiles(f, 'AccountTierTrigger', `trigger AccountTierTrigger on Account (before update) {\n    Account a = Trigger.new[0];\n    if (a.Credit_Limit__c > 100000) {\n        a.Customer_Tier__c = 'Gold';\n    }\n}\n`, true);
  apexFiles(
    f,
    'OrderService',
    `public with sharing class OrderService {\n    public static void setRushWindow(List<Order> orders) {\n        for (Order o : orders) {\n            if (o.Rush_Order__c && String.isBlank(o.Delivery_Window__c)) {\n                o.Delivery_Window__c = 'Morning';\n            }\n        }\n    }\n\n    public static Integer openOrders(Id accountId) {\n        return [SELECT COUNT() FROM Order WHERE AccountId = :accountId AND Status = 'Draft'];\n    }\n}\n`,
  );
  apexFiles(
    f,
    'OrderTrigger',
    `trigger OrderTrigger on Order (before insert, before update, after update) {\n    if (Trigger.isBefore) {\n        OrderService.setRushWindow(Trigger.new);\n    }\n    if (Trigger.isAfter) {\n        for (Order o : Trigger.new) {\n            List<Work_Order__c> wos = [SELECT Id, Stage__c FROM Work_Order__c WHERE Order__c = :o.Id];\n            for (Work_Order__c w : wos) {\n                w.Stage__c = 'Scheduled';\n            }\n            update wos;\n        }\n    }\n}\n`,
    true,
  );
  apexFiles(
    f,
    'DeliveryZoneController',
    `public with sharing class DeliveryZoneController {\n    @AuraEnabled\n    public static List<Delivery_Zone__c> search(String code) {\n        String q = 'SELECT Id, Zone_Code__c, Surcharge__c FROM Delivery_Zone__c WHERE Zone_Code__c LIKE \\'%' + code + '%\\'';\n        return Database.query(q);\n    }\n}\n`,
  );
  f['flows/Order_Set_Region.flow'] = xml(
    'Flow',
    `    <apiVersion>60.0</apiVersion>
    <label>Order - Set Region</label>
    <loops>
        <name>Each_Line</name>
        <collectionReference>Get_Work_Orders</collectionReference>
        <iterationOrder>Asc</iterationOrder>
        <nextValueConnector>
            <targetReference>Get_Zone</targetReference>
        </nextValueConnector>
    </loops>
    <processType>AutoLaunchedFlow</processType>
    <recordLookups>
        <name>Get_Work_Orders</name>
        <connector>
            <targetReference>Each_Line</targetReference>
        </connector>
        <object>Work_Order__c</object>
        <filters>
            <field>Order__c</field>
            <operator>EqualTo</operator>
            <value>
                <elementReference>$Record.Id</elementReference>
            </value>
        </filters>
    </recordLookups>
    <recordLookups>
        <name>Get_Zone</name>
        <connector>
            <targetReference>Each_Line</targetReference>
        </connector>
        <object>Delivery_Zone__c</object>
        <filters>
            <field>Zone_Code__c</field>
            <operator>EqualTo</operator>
            <value>
                <elementReference>$Record.Region__c</elementReference>
            </value>
        </filters>
    </recordLookups>
    <recordUpdates>
        <name>Update_Order</name>
        <inputReference>$Record</inputReference>
    </recordUpdates>
    <start>
        <connector>
            <targetReference>Get_Work_Orders</targetReference>
        </connector>
        <object>Order</object>
        <recordTriggerType>CreateAndUpdate</recordTriggerType>
        <triggerType>RecordAfterSave</triggerType>
    </start>
    <status>Active</status>
`,
  );
  f['flows/Account_Tier_Review.flow'] = xml(
    'Flow',
    `    <apiVersion>60.0</apiVersion>
    <label>Account - Tier Review</label>
    <processType>AutoLaunchedFlow</processType>
    <recordUpdates>
        <name>Set_Tier</name>
        <faultConnector>
            <targetReference>Log_Error</targetReference>
        </faultConnector>
        <inputAssignments>
            <field>Customer_Tier__c</field>
            <value>
                <stringValue>Silver</stringValue>
            </value>
        </inputAssignments>
        <inputReference>$Record</inputReference>
    </recordUpdates>
    <actionCalls>
        <name>Log_Error</name>
        <actionName>OrderService</actionName>
        <actionType>apex</actionType>
    </actionCalls>
    <start>
        <connector>
            <targetReference>Set_Tier</targetReference>
        </connector>
        <filterFormula>ISCHANGED({!$Record.Credit_Limit__c})</filterFormula>
        <object>Account</object>
        <recordTriggerType>Update</recordTriggerType>
        <triggerType>RecordBeforeSave</triggerType>
    </start>
    <status>Active</status>
`,
  );
  const layout = (fields: string[]) =>
    xml(
      'Layout',
      `    <layoutSections>
        <customLabel>false</customLabel>
        <detailHeading>false</detailHeading>
        <editHeading>true</editHeading>
        <label>Information</label>
        <layoutColumns>
${fields.map((x) => `            <layoutItems>\n                <behavior>${x === 'Name' ? 'Required' : 'Edit'}</behavior>\n                <field>${x}</field>\n            </layoutItems>\n`).join('')}        </layoutColumns>
        <style>OneColumn</style>
    </layoutSections>
`,
    );
  f['layouts/Account-Account Layout.layout'] = layout(['Name', 'Region__c', 'Customer_Tier__c', 'Credit_Limit__c', 'Delivery_Zone__c']);
  f['layouts/Order-Order Layout.layout'] = layout(['OrderNumber', 'Requested_Date__c', 'Delivery_Window__c', 'Rush_Order__c', ...(sandbox && variant === 0 ? ['Carrier__c'] : [])]);
  f['layouts/Opportunity-Opportunity Layout.layout'] = layout(['Name', 'Discount__c', 'Approval_Status__c']);
  f['permissionsets/Sales_User.permissionset'] = xml(
    'PermissionSet',
    `    <classAccesses>
        <apexClass>DeliveryZoneController</apexClass>
        <enabled>true</enabled>
    </classAccesses>
    <description>Standard access for the sales team.</description>
${['Account.Customer_Tier__c', 'Account.Region__c', 'Opportunity.Discount__c', 'Order.Delivery_Window__c', 'Order.Requested_Date__c'].map((x) => `    <fieldPermissions>\n        <editable>true</editable>\n        <field>${x}</field>\n        <readable>true</readable>\n    </fieldPermissions>\n`).join('')}    <hasActivationRequired>false</hasActivationRequired>
    <label>Sales User</label>
    <objectPermissions>
        <allowCreate>true</allowCreate>
        <allowDelete>false</allowDelete>
        <allowEdit>true</allowEdit>
        <allowRead>true</allowRead>
        <modifyAllRecords>false</modifyAllRecords>
        <object>Discount_Approval__c</object>
        <viewAllRecords>false</viewAllRecords>
    </objectPermissions>
`,
  );
  f['permissionsets/Integration_Admin.permissionset'] = xml(
    'PermissionSet',
    `    <description>Used by the integration user.</description>
    <hasActivationRequired>false</hasActivationRequired>
    <label>Integration Admin</label>
    <objectPermissions>
        <allowCreate>true</allowCreate>
        <allowDelete>true</allowDelete>
        <allowEdit>true</allowEdit>
        <allowRead>true</allowRead>
        <modifyAllRecords>true</modifyAllRecords>
        <object>Work_Order__c</object>
        <viewAllRecords>true</viewAllRecords>
    </objectPermissions>
    <userPermissions>
        <enabled>true</enabled>
        <name>ModifyAllData</name>
    </userPermissions>
`,
  );
  f['labels/CustomLabels.labels'] = xml(
    'CustomLabels',
    `    <labels>
        <fullName>Rush_Order_Warning</fullName>
        <language>en_US</language>
        <protected>false</protected>
        <shortDescription>Rush order warning</shortDescription>
        <value>Rush orders are delivered within 24 hours.</value>
    </labels>
    <labels>
        <fullName>Discount_Needs_Approval</fullName>
        <language>en_US</language>
        <protected>false</protected>
        <shortDescription>Discount approval message</shortDescription>
        <value>This discount needs approval.</value>
    </labels>
`,
  );
  if (sandbox && variant === 0) f['classes/OpportunityTriggerHandler.cls'] = OPP_HANDLER_V1.replace("System.debug('Checked opportunity ' + opp.Id);\n", '');
  return f;
}

/** Lists the components in a file set, with their metadata type and full name. */
export function componentsOf(files: Record<string, string>): { type: string; fullName: string; file: string }[] {
  const out: { type: string; fullName: string; file: string }[] = [];
  const folders: Record<string, [string, string]> = { classes: ['ApexClass', 'cls'], triggers: ['ApexTrigger', 'trigger'], flows: ['Flow', 'flow'], objects: ['CustomObject', 'object'], layouts: ['Layout', 'layout'], permissionsets: ['PermissionSet', 'permissionset'], labels: ['CustomLabels', 'labels'] };
  for (const p of Object.keys(files)) {
    if (p.endsWith('-meta.xml')) continue;
    const [folder, file] = p.split('/');
    const t = folders[folder];
    if (!t) continue;
    const name = file.replace(new RegExp(`\\.${t[1]}$`), '');
    out.push({ type: t[0], fullName: name, file: p });
    if (t[0] === 'CustomObject') {
      for (const m of files[p].matchAll(/<(fields|validationRules|recordTypes)>\s*<fullName>([^<]+)<\/fullName>/g)) {
        out.push({ type: m[1] === 'fields' ? 'CustomField' : m[1] === 'validationRules' ? 'ValidationRule' : 'RecordType', fullName: `${name}.${m[2]}`, file: p });
      }
    }
    if (t[0] === 'CustomLabels') for (const m of files[p].matchAll(/<labels>\s*<fullName>([^<]+)<\/fullName>/g)) out.push({ type: 'CustomLabel', fullName: m[1], file: p });
  }
  return out;
}

function stamp(o: SimOrg, daysAgo: (i: number) => number): void {
  componentsOf(o.files).forEach((c, i) => {
    const d = new Date(Date.UTC(2026, 10, 30) - daysAgo(i) * 86400_000).toISOString();
    const by = PEOPLE[(i * 7 + o.key.length) % 5];
    o.props[`${c.type}:${c.fullName}`] = { createdBy: PEOPLE[(i + 2) % 5], createdDate: new Date(Date.parse(d) - 200 * 86400_000).toISOString(), modifiedBy: by, modifiedDate: d, id: recId(c.type === 'ApexClass' ? '01p' : c.type === 'ApexTrigger' ? '01q' : c.type === 'CustomField' ? '00N' : '0Xx', `${o.key}:${c.type}:${c.fullName}`) };
  });
}

/** Ticket keys in comments use the customer's own (invented) project prefix. */
const brand = (files: Record<string, string>, key: string): Record<string, string> => Object.fromEntries(Object.entries(files).map(([p, c]) => [p, c.replace(/NGL(SUP|IMP)-/g, `${key.toUpperCase()}$1-`)]));

export function demoOrgs(): SimOrg[] {
  const defs: { key: string; customer: string; name: string; variant: number; sandboxes: { key: string; name: string; registered: boolean }[] }[] = [
    { key: 'ngl', customer: 'Northgate Logistics', name: 'Northgate Logistics', variant: 0, sandboxes: [{ key: 'ngl-uat', name: 'UAT', registered: true }, { key: 'ngl-dev', name: 'DEV', registered: false }] },
    { key: 'bpe', customer: 'Bluepeak Energy', name: 'Bluepeak Energy', variant: 1, sandboxes: [{ key: 'bpe-qa', name: 'QA', registered: true }] },
    { key: 'alt', customer: 'Altamira Retail', name: 'Altamira Retail', variant: 2, sandboxes: [{ key: 'alt-uat', name: 'UAT', registered: false }] },
  ];
  const out: SimOrg[] = [];
  for (const d of defs) {
    const prod: SimOrg = {
      key: d.key,
      kind: 'prod',
      orgId: orgId(`prod-${d.key}`),
      name: d.name,
      customer: d.customer,
      clientId: `demo-client-${d.key}`,
      clientSecret: `demo-secret-${d.key}`,
      username: `integration@${d.key}.example`,
      password: `DemoPass-${d.key}-1`,
      token: `TOKEN${d.key.toUpperCase()}`,
      files: brand(baseOrg(d.variant, false), d.key),
      props: {},
      audit: [],
      sandboxes: [],
      canReadSandboxes: d.key !== 'alt',
    };
    stamp(prod, (i) => 20 + ((i * 13) % 300));
    out.push(prod);
    for (const s of d.sandboxes) {
      const sb: SimOrg = {
        key: s.key,
        kind: 'sandbox',
        orgId: orgId(`sbx-${s.key}`),
        name: d.name,
        customer: d.customer,
        sandboxName: s.name,
        prodKey: d.key,
        clientId: `demo-client-${s.key}`,
        clientSecret: `demo-secret-${s.key}`,
        username: `integration@${d.key}.example.${s.name.toLowerCase()}`,
        password: `DemoPass-${s.key}-1`,
        token: `TOKEN${s.key.replace('-', '').toUpperCase()}`,
        files: brand(baseOrg(d.variant, true), d.key),
        props: {},
        audit: [],
        canReadSandboxes: false,
      };
      stamp(sb, (i) => 3 + ((i * 11) % 120));
      prod.sandboxes!.push({ SandboxName: s.name, SandboxOrganization: sb.orgId.slice(0, 15), Status: 'Completed', EndDate: '2026-10-02T08:00:00.000+0000' });
      out.push(sb);
    }
  }
  for (const o of out) {
    o.audit = [
      { Id: recId('0Ya', `${o.key}1`), CreatedDate: '2026-11-21T10:12:00.000+0000', CreatedBy: { Name: 'Mika Laine' }, Action: 'changedApexClass', Section: 'Apex Class', Display: 'Changed Class code: OpportunityTriggerHandler' },
      { Id: recId('0Ya', `${o.key}2`), CreatedDate: '2026-11-18T15:40:00.000+0000', CreatedBy: { Name: 'Dana Ortiz' }, Action: 'changedValidationFormula', Section: 'Customize Orders', Display: 'Changed validation formula Requested_Date_In_Future' },
      { Id: recId('0Ya', `${o.key}3`), CreatedDate: '2026-11-02T09:05:00.000+0000', CreatedBy: { Name: 'Jonas Berg' }, Action: 'createdCF', Section: 'Customize Accounts', Display: 'Created custom field Customer Since (Date)' },
    ];
  }
  return out;
}

/** Simulated changes made in the org by people between refreshes, to give the demo a history. */
export function evolve(orgs: SimOrg[], round: number): void {
  const now = new Date(Date.UTC(2026, 11, 1 + round)).toISOString();
  const touch = (o: SimOrg, key: string, by: string) => {
    const p = o.props[key];
    if (p) {
      p.modifiedBy = by;
      p.modifiedDate = now;
    }
    o.audit.unshift({ Id: recId('0Ya', `${o.key}-evolve-${round}-${key}`), CreatedDate: now.replace('Z', '+0000'), CreatedBy: { Name: by }, Action: 'changed', Section: key.split(':')[0], Display: `Changed ${key.split(':')[1]}` });
  };
  for (const o of orgs) {
    if (round === 1) {
      o.files['classes/DiscountCalculator.cls'] = o.files['classes/DiscountCalculator.cls'].replace("'Bronze' => 10", "'Bronze' => 10, 'Platinum' => 35").replace('public static Decimal maxFor', '    // NGLSUP-1107: add Platinum tier\n    public static Decimal maxFor'.trimStart());
      touch(o, 'ApexClass:DiscountCalculator', 'Ana Ruiz');
      o.files['objects/Account.object'] = o.files['objects/Account.object'].replace('<fullName>Gold</fullName>', '<fullName>Platinum</fullName>\n                    <default>false</default>\n                    <label>Platinum</label>\n                </value>\n                <value>\n                    <fullName>Gold</fullName>');
      touch(o, 'CustomField:Account.Customer_Tier__c', 'Ana Ruiz');
    }
    if (round === 2) {
      o.files['classes/OrderService.cls'] = o.files['classes/OrderService.cls'].replace("o.Delivery_Window__c = 'Morning';", "// NGLIMP-305: rush orders go out in the morning slot\n                o.Delivery_Window__c = 'Morning';");
      touch(o, 'ApexClass:OrderService', 'Tom Okafor');
      o.files['classes/DiscountCalculator.cls'] = o.files['classes/DiscountCalculator.cls'].replace("'Platinum' => 35", "'Platinum' => 40");
      touch(o, 'ApexClass:DiscountCalculator', 'Jonas Berg');
      o.files['objects/Order.object'] = o.files['objects/Order.object'].replace('Requested_Date__c &lt; TODAY()', 'Requested_Date__c &lt; TODAY() - 1');
      touch(o, 'ValidationRule:Order.Requested_Date_In_Future', 'Dana Ortiz');
    }
  }
}
