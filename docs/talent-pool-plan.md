# Architecture Plan: Ashby Application → Sam Talent Pool

> **This was the plan. What was built is in [talent-pool-contract.md](talent-pool-contract.md)** — it runs on the scheduled pass rather than the webhook, and is gated on the candidate's own Yes/No answer.

Ashby's webhook only signals that an application arrived; it doesn't carry the form. This document details how our endpoint verifies the signal, re-reads canonical data from Ashby by ID, strips sensitive telemetry via an allowlist, and upserts typed profiles into the Sam talent pool.

---

## 1. System Flow & Architecture

```mermaid
flowchart TD
    subgraph Ashby ["Ashby ATS"]
        AS_EVENT["Candidate Submits Application"] --> AS_WH["Webhook: applicationSubmit<br/>(Carries appId, candId, jobId ONLY)"]
        AS_API["Ashby REST API<br/>(application.info + candidate.info + fileHandle)"]
    end

    subgraph IntegrationLayer ["Sam Ashby Integration Service"]
        direction TB
        WH_EP["POST /webhooks/applicationSubmit"]
        HMAC{"1. HMAC Verification<br/>(Secret fail-closed)"}
        DEDUPE{"2. Deduplication<br/>& Delivery Log"}
        HYDRATE["3. Ingest Hydration<br/>applicationForm.js"]
        ALLOWLIST["4. Allowlist Filter<br/>toTalentProfile()"]
        
        WH_EP --> HMAC
        HMAC -- Valid Signature --> DEDUPE
        HMAC -- Missing Secret / Invalid --> REJECT["401 / 500 Reject"]
        DEDUPE -- New Delivery --> HYDRATE
        DEDUPE -- Duplicate Delivery --> ACK["200 OK (Idempotent)"]

        HYDRATE <-->|Read form submissions + handles| AS_API
        HYDRATE --> ALLOWLIST
    end

    subgraph DataBoundary ["Privacy & Scrubbing Boundary"]
        DROPPED[/"❌ STRIPPED & DROPPED:<br/>• submitterClientIp<br/>• submitterUserAgent<br/>• hiringTeam & creditedToUser<br/>• isPrivate custom fields<br/>• fraudStatus<br/>• Sam internal files (isSamGenerated)"/]
        KEPT[/"✅ ALLOWLISTED & RETAINED:<br/>• Canonical Identity (name, email, phone, links)<br/>• Typed Form Answers ({path, title, type, value})<br/>• Permanent File Bytes + SHA256 (no expiring URLs)<br/>• Explicit Consent Flag"/]
    end

    ALLOWLIST -.-> DROPPED
    ALLOWLIST ==> KEPT

    subgraph SamTalentPool ["Sam Platform & Talent Pool"]
        PUT_API["PUT /api/v1/talent-pool/profiles<br/>Key: ashby:{companyId}:{candidateId}"]
        STORE[("Encrypted Pool Storage<br/>• Scoped by companyId<br/>• Résumés in Private S3 Bucket<br/>• Immutable Audit Log")]
        SCORING["Async Fit & Coverage Scoring<br/>(Existing grading pipeline unaffected)"]

        KEPT --> PUT_API
        PUT_API --> STORE
        PUT_API -.-> SCORING
    end

    ALLOWLIST --> ACK
```

---

## 2. Sequence Diagram: Ingestion & Hydration

```mermaid
sequenceDiagram
    autonumber
    actor Candidate as Candidate
    participant Ashby as Ashby ATS
    participant Svc as Integration Svc (server.js)
    participant Ingest as applicationForm.js
    participant Sam as Sam Talent Pool API

    Candidate->>Ashby: Submits Application Form
    Ashby->>Svc: POST /webhooks/applicationSubmit (appId, candId)
    
    rect rgb(240, 248, 255)
        Note over Svc: 1. Fail-closed HMAC validation<br/>2. Envelope deduplication check
    end

    Svc->>Ingest: Re-fetch canonical records(appId, candId)
    
    rect rgb(255, 250, 240)
        Note over Ingest,Ashby: Hydration via Ashby API under our key
        Ingest->>Ashby: application.info(appId, expand: ["applicationFormSubmissions"])
        Ashby-->>Ingest: Form submissions, custom questions, file IDs
        Ingest->>Ashby: candidate.info(candId)
        Ashby-->>Ingest: Candidate profile, resumeFileHandle, fileHandles
        Ingest->>Ashby: Match file ID to handle & fetchFile(handle)
        Ashby-->>Ingest: Raw file bytes (compute SHA256)
    end

    rect rgb(240, 255, 240)
        Note over Ingest: toTalentProfile() Allowlist Transform<br/>Permanently drop IPs, User-Agent, internal ATS metadata
    end

    Ingest->>Sam: PUT /api/v1/talent-pool/profiles (Key: ashby:{org}:{candId})
    Sam-->>Ingest: 200 OK (Profile upserted)
    
    Ingest-->>Svc: Ingestion succeeded
    Svc-->>Ashby: 200 OK { id: applicationId }
    
    Note over Svc,Sam: Existing scoring pipeline executes downstream as today
```

---

## 3. Data Privacy & Allowlist Filter Matrix

```mermaid
flowchart LR
    subgraph RawData ["Raw Ashby Payload Sources"]
        R_APP["application.info<br/>• answers<br/>• submitterClientIp<br/>• submitterUserAgent<br/>• fraudStatus"]
        R_CAND["candidate.info<br/>• name, email, phone<br/>• hiringTeam<br/>• creditedToUser<br/>• private notes"]
        R_FILE["resumeFileHandle<br/>• signed Ashby URLs<br/>• Sam-generated files"]
    end

    subgraph AllowlistEngine ["toTalentProfile() Sanitizer"]
        direction TB
        RULE1["1. Map by field.path & type (not titles)"]
        RULE2["2. Compute SHA256 on byte buffer"]
        RULE3["3. Inspect Consent Field"]
        RULE4["4. Drop non-allowlisted properties"]
        RULE1 --- RULE2 --- RULE3 --- RULE4
    end

    subgraph CleanPayload ["Outbound Sam TalentProfile"]
        C_ID["Identity<br/>name, emails, phones, links,<br/>location, current title & school"]
        C_ANS["Application Answers<br/>[{ path, title, type, value }]"]
        C_FILES["Static Attachments<br/>[{ id, name, sha256, role, bytes }]"]
        C_META["Tenant Metadata<br/>companyId, candidateId, consentStatus"]
    end

    RawData ==> AllowlistEngine
    AllowlistEngine ==> CleanPayload
```

| Field / Property | Source | Action | Rationale |
|---|---|---|---|
| `submitterClientIp`, `submitterUserAgent` | Ashby Application | ❌ **Drop** | Invasive telemetry. PII liability. Never forwarded. |
| `hiringTeam`, `creditedToUser` | Ashby Candidate | ❌ **Drop** | Employer ATS internal operations; irrelevant to candidate profile. |
| `fraudStatus`, `isPrivate` fields | Ashby Custom Fields | ❌ **Drop** | Confidential recruiter notes must never leak. |
| `isSamGenerated` files | Ashby File Handles | ❌ **Drop** | Prevents circular ingest of Sam's own reports. |
| **Candidate Identity** (name, email, phone, links) | Ashby Candidate | ✅ **Allowlist** | Canonical contact and background data. Ashby is system of record. |
| **Form Answers** (`{path, title, type, value}`) | Ashby Application | ✅ **Allowlist** | Scoped to application; mapped by path/type, not volatile titles. |
| **File Attachments** (bytes + SHA256) | Ashby File Handles | ✅ **Allowlist** | Stored in private S3 bucket; never rely on expiring signed URLs. |
| **Consent Flag** | Ashby Form Field | ⚠️ **Gatekeeper** | Controls talent pool retention vs. active application duration. |

---

## 4. Lifecycle Synchronization & Events

```mermaid
stateDiagram-v2
    [*] --> NewApplication: Candidate Applies via Ashby

    state NewApplication {
        [*] --> IngestForm: Webhook applicationSubmit
        IngestForm --> UpsertPool: Hydrate & Allowlist
        UpsertPool --> ActiveProfile: Keyed ashby:{companyId}:{candidateId}
    }

    state ActiveProfile {
        [*] --> InPool
        InPool --> InPool: Backfill / Sweep Reconciliation (Idempotent)
    }

    state ReconciliationEvents {
        candidateMerge --> Merged: reconcileMerge
        note right of Merged
            Move application records to
            surviving candidate ID
        end note

        candidateDelete --> HardDeleted: candidateDelete
        note right of HardDeleted
            Hard-delete profile & files
            (GDPR Right to Erasure)
        end note

        candidateAnonymize --> Scrubbed: candidate.anonymize
        note right of Scrubbed
            Erase PII while preserving
            anonymized rubrics
        end note
    }

    ActiveProfile --> candidateMerge: Recruiter merges candidate
    ActiveProfile --> candidateDelete: Candidate requests deletion
    ActiveProfile --> candidateAnonymize: Ashby retention rule fires

    Merged --> ActiveProfile: Repointed
    HardDeleted --> [*]
    Scrubbed --> [*]
```

---

## 5. Implementation Roadmap

1. **Fail-closed Secret Check** (`server.js:29`):
   - Refuse server boot if `ASHBY_WEBHOOK_SECRET` is unset.
   - Enforce HMAC verification before reading the payload.
2. **Form Ingest Module** (`ingest/applicationForm.js`):
   - `application.info` with `expand: ["applicationFormSubmissions"]`.
   - `candidate.info` for canonical contact data.
   - `fetchFile` matching `file.id` to `resumeFileHandle`/`fileHandles`.
3. **Allowlist Transformer** (`toTalentProfile()`):
   - Pure function mapping strictly allowlisted properties.
   - Type-validated answer list with fallback string preservation.
   - SHA256 checksum calculation for binaries.
4. **Talent Pool Client** (`samTalentPool.js`):
   - Calls `PUT /api/v1/talent-pool/profiles`.
   - Idempotent upsert keying on `ashby:{companyId}:{candidateId}`.
5. **Lifecycle Hooks**:
   - `candidateMerge`: Update `reconcileMerge` to re-key applications.
   - `candidateDelete`: Add action in `parseEnvelope` to trigger profile purge.
   - Periodic sweep over `postAll(listApplications)` for catch-up and manual applicants.
