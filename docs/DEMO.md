# Forge Orgsmith — demo

Everything in the demo is invented: customers, orgs, people, tickets. Salesforce is replaced by the built-in
simulator, and the "model" is a deterministic demo planner unless Azure OpenAI is configured.

## Start

```
npm run build
node dist/orgsmith.cjs demo
```

Then open http://127.0.0.1:8080

## Sign-in (demo database only)

| User | Password | What they can do |
|---|---|---|
| `admin` | `Orgsmith-Admin-2026` | Administrator: everything, including Admin pages |
| `dana` | `Orgsmith-Dana-2026` | change on Northgate Logistics, change on Bluepeak Energy |
| `mika` | `Orgsmith-Mika-2026` | approve on Northgate Logistics, approve on Altamira Retail, view on Bluepeak Energy |

The two-person rule is on: Dana builds a change set, Mika approves it.

## Sandboxes to add by hand (Admin > Orgs & sandboxes > Add sandbox)

Two sandboxes are already registered and verified. These two are not, so you can show the add-and-verify flow:

| Production | Sandbox | Org id | Sign-in URL | Client id | Client secret | User name | Password | Security token |
|---|---|---|---|---|---|---|---|---|
| Northgate Logistics Production | DEV | `00DPoKH11IqJLPWMT4` | `http://127.0.0.1:7781/sandbox/ngl-dev` | `demo-client-ngl-dev` | `demo-secret-ngl-dev` | `integration@ngl.example.dev` | `DemoPass-ngl-dev-1` | `TOKENNGLDEV` |
| Altamira Retail Production | UAT | `00DzLkTq4bmXn1nUCC` | `http://127.0.0.1:7781/sandbox/alt-uat` | `demo-client-alt-uat` | `demo-secret-alt-uat` | `integration@alt.example.uat` | `DemoPass-alt-uat-1` | `TOKENALTUAT` |

- Northgate DEV verifies fully (Northgate production can read its sandbox list).
- Altamira UAT ends as **unconfirmed**: that production user cannot read the sandbox list, so an
  administrator confirms it by hand (with a reason).
- Try typing a production org id as a sandbox, or a login.salesforce.com address: both are refused.

## A demo script

1. Sign in as `dana`. Portfolio → Northgate Logistics → UAT sandbox.
2. Explorer → Apex classes → OpportunityTriggerHandler: red lines are rule findings. Ask for a model review
   (demo reviewer) to get a proposed rewrite. History tab: revisions, who and when, tickets.
3. Graph: open Order.Delivery_Window__c and switch between "used by" and "uses".
4. Change requests → CR-0001 "Add the Evening delivery window": Analyse. The planner investigates the
   sandbox live, uses the Order wiki, and proposes the change. Create the change set, Validate, Ask for approval.
5. Sign in as `mika`: Approvals → approve → Deploy. The sandbox changes; production never does.
6. Drift: compare Northgate production with UAT.
