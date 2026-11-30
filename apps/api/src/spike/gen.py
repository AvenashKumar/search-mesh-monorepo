"""Spike 1 corpus generator. Deterministic (seed 42). 100 docs, 10 topics x 10 docs.
Each doc has 3-5 chunks. Writes /tmp/spike/corpus.sql and /tmp/spike/corpus.json.
No em dash anywhere."""
import json, random, hashlib
random.seed(42)

TOPICS = {
 "payments_refund": ["refund", "payment", "chargeback", "card", "transaction", "reimburse", "billing", "purchase"],
 "auth_oauth": ["password", "login", "oauth", "authentication", "two-factor", "session", "token", "signin"],
 "shipping_tracking": ["parcel", "shipment", "delivery", "tracking", "courier", "package", "address", "dispatch"],
 "invoice_tax": ["invoice", "vat", "tax", "receipt", "billing address", "fiscal", "deduction", "ledger"],
 "api_ratelimit": ["api", "rate limit", "throttle", "quota", "endpoint", "request", "key", "429"],
 "account_delete": ["delete account", "close account", "erase data", "gdpr", "export data", "profile", "deactivate"],
 "subscription_cancel": ["subscription", "cancel plan", "renewal", "trial", "upgrade", "downgrade", "prorate", "billing cycle"],
 "password_reset": ["reset password", "forgot password", "recovery email", "reset link", "temporary code", "new password"],
 "support_ticket": ["support ticket", "helpdesk", "agent", "escalate", "response time", "sla", "priority"],
 "webhook_events": ["webhook", "event", "callback", "payload", "signature", "retry", "endpoint", "notification"],
}
FILLER = ["the", "customer", "can", "please", "note", "system", "service", "available", "contact", "within", "days", "online", "account", "page", "click", "follow", "steps", "guide", "help", "centre"]

docs = []
for topic, vocab in TOPICS.items():
    for i in range(10):
        title = f"{topic.replace('_',' ')} guide {i+1}"
        nchunks = 3 + (i % 3)  # 3,4,5
        chunks = []
        for c in range(nchunks):
            words = []
            # 60 percent topic vocab, 40 percent filler, so topics stay separable
            for _ in range(45):
                words.append(random.choice(vocab) if random.random() < 0.6 else random.choice(FILLER))
            # anchor phrase in chunk 0 so the intended doc is findable
            if c == 0:
                words = [vocab[0], vocab[1], vocab[2]] + words
            chunks.append(" ".join(words) + ".")
        docs.append({"id": f"doc-{topic}-{i+1:02d}", "topic": topic, "title": title, "chunks": chunks})

with open("/tmp/spike/corpus.json", "w") as f:
    json.dump(docs, f, indent=1)

lines = []
lines.append("INSERT INTO workspaces(id,name,owner_user_id,created_at) VALUES('ws-spike','spike','u1',1700000000);")
lines.append("INSERT INTO collections(id,workspace_id,name,created_at) VALUES('col-spike','ws-spike','spike',1700000000);")
for d in docs:
    h = hashlib.sha256(d["title"].encode()).hexdigest()[:16]
    lines.append(f"INSERT INTO documents(id,workspace_id,collection_id,title,source,content_hash,created_at) VALUES('{d['id']}','ws-spike','col-spike','{d['title']}','manual','{h}',1700000000);")
    lines.append(f"INSERT INTO document_acls(document_id,workspace_id,principal,permission) VALUES('{d['id']}','ws-spike','u1','read');")
    for j, text in enumerate(d["chunks"]):
        cid = f"{d['id']}-c{j}"
        esc = text.replace("'", "''")
        lines.append(f"INSERT INTO chunks(id,workspace_id,document_id,collection_id,ord,text,created_at) VALUES('{cid}','ws-spike','{d['id']}','col-spike',{j},'{esc}',1700000000);")
        # FTS5 external-content: one explicit FTS row per chunk (no triggers fire)
        lines.append(f"INSERT INTO chunks_fts(rowid, text) SELECT rowid, text FROM chunks WHERE id='{cid}';")
lines.append("INSERT INTO jobs(id,workspace_id,collection_id,status,total_chunks,done_chunks,created_at,updated_at) VALUES('job-spike','ws-spike','col-spike','done',0,0,1700000000,1700000000);")
with open("/tmp/spike/corpus.sql", "w") as f:
    f.write("\n".join(lines) + "\n")
print(f"docs={len(docs)} chunks={sum(len(d['chunks']) for d in docs)}")
print(f"chunks per doc: min {min(len(d['chunks']) for d in docs)} max {max(len(d['chunks']) for d in docs)}")
