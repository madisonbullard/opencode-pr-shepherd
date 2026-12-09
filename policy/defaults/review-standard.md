---
id: review-standard
name: Review standard
applies_to: review
---

Ground findings in the changed code. Name the file and line you read, what goes
wrong or what burden the change adds, and who is affected.

Severity:

- critical: an outage, lost data, or a flaw an attacker can use.
- major: wrong behavior that users or callers will meet, or a broken promise in an interface.
- minor: a real defect or concrete design burden with a small reach.
- nit: optional polish. Report very few.

Skip style problems that automated tools already check. Skip personal taste.
