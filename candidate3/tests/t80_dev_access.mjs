/** Access, transport, enrollment and operator bootstrap for candidate C. */
import * as A from "./devlib.mjs";
const { L } = A;

export async function run() {
  await A.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-B", "Boris");
    const vera = await L.join(s.base, "7B-A", "Vera");

    /* ---------------- operator bootstrap ---------------- */
    L.eq((await L.req(s.base, "/api/operator/dev-policy")).status, 404, "t80: no operator token -> 404");
    L.eq((await L.req(s.base, "/api/operator/dev-policy", { headers: { "x-operator-token": "wrong" } })).status, 404, "t80: wrong operator token -> the same 404");
    const pol = await A.opGet(s, "/api/operator/dev-policy");
    L.eq(pol.status, 200, "t80: the operator can read policy");
    L.eq(pol.json.policy.enabled, 1, "t80: the API is enabled by default");
    L.eq((await L.req(s.base, "/api/operator/agent-requests", { method: "POST", headers: { "x-operator-token": A.OP_TOKEN }, body: { classId: "7a", participantId: anna.id, name: "x", scopes: ["read"] } })).status, 404, "t80: there is no operator request/mint route");

    const client = await A.registerClient(s, { name: "Registered diary sync", scopes: ["read", "propose"] });
    L.check(/^[0-9a-f]{10}$/.test(client.clientId), "t80: client id is opaque");
    L.check(/^tdcs_/.test(client.clientSecret), "t80: the client secret is shown once");
    const clients = await A.opGet(s, "/api/operator/dev-clients");
    L.check(!JSON.stringify(clients.json).includes(client.clientSecret), "t80: the client listing never contains the secret");

    /* ---------------- enrollment is two-party and subject-free ---------------- */
    const badClient = await A.enroll(s, { clientId: client.clientId, clientSecret: "tdcs_" + "0".repeat(10) + "_" + "A".repeat(43) });
    L.eq(badClient.status, 401, "t80: a wrong client secret is refused");
    const badScope = await A.enroll(s, client, { scopes: ["key:manage"] });
    L.eq(badScope.status, 403, "t80: a client cannot request a scope it was not registered for");
    const ask = await A.enroll(s, client);
    L.eq(ask.status, 201, "t80: a registered client can open an enrollment");
    L.eq(ask.json.requested.clientName, "Registered diary sync", "t80: the human sees the registered name");
    L.check(!("classId" in ask.json.requested) && !("participantId" in ask.json.requested), "t80: the request names no class or pupil");
    const reqRow = A.dbOne(s.db, "SELECT class_id, participant_id FROM dev_enrollments WHERE id = ?", ask.json.requestId);
    L.eq(reqRow.class_id, null, "t80: no class is bound before approval");
    L.eq(reqRow.participant_id, null, "t80: no pupil is bound before approval");

    const prev = await A.preview(s, anna, ask.json.userCode);
    L.eq(prev.status, 200, "t80: the human can preview the request");
    L.check(prev.text.includes("Registered diary sync"), "t80: the preview shows the registered app name");
    L.check(prev.text.includes("homework"), "t80: ... and the scope text");
    const dec = await A.decide(s, anna, ask.json.userCode, "approve");
    L.eq(dec.status, 303, "t80: the human approves");
    const col = await A.collect(s, ask.json.requestId, ask.json.deviceCode);
    L.eq(col.status, 201, "t80: the device collects exactly once");
    L.check(/^tdc_/.test(col.json.secret), "t80: the token is a tdc_ secret");
    L.eq((await A.collect(s, ask.json.requestId, ask.json.deviceCode)).status, 409, "t80: a second collection is refused");
    L.check(!JSON.stringify(A.dbRows(s.db, "SELECT * FROM dev_tokens")).includes(col.json.secret), "t80: the plaintext is not at rest");
    L.check(!JSON.stringify(A.dbRows(s.db, "SELECT * FROM dev_enrollments")).includes(col.json.secret), "t80: ... not in the enrollment either");

    const secret = col.json.secret;
    const meta = await A.dev(s, secret, "/api/v1/meta");
    L.eq(meta.status, 200, "t80: the token works");
    L.eq(meta.json.participant.id, anna.id, "t80: it is owned by the approver, not by the requester");
    L.eq(meta.json.token.clientId, client.clientId, "t80: it is bound to the registered client");
    L.check(meta.json.mode.includes("propose"), "t80: the mode says read+propose");

    /* ---------------- read isolation ---------------- */
    const day = await A.dev(s, secret, "/api/v1/days/" + A.T);
    L.eq(day.status, 200, "t80: a day read works");
    L.check(day.json.lessons.some((l) => l.subject === "Algebra"), "t80: the shared lesson is visible");
    L.check(!day.json.lessons.some((l) => l.subject === "English" && l.group === "B"), "t80: the other track is not");
    const engB = await A.devCell(s, (await A.mint(s, boris)).secret, "English", "B");
    L.eq((await A.dev(s, secret, "/api/v1/cells/" + engB.cellId)).status, 404, "t80: another track's cell is not found");
    L.eq((await A.dev(s, secret, "/api/v1/cells/" + engB.cellId + "/history")).status, 404, "t80: ... nor its history");
    const veraKey = await A.mint(s, vera);
    const veraDay = await A.dev(s, veraKey.secret, "/api/v1/days/" + A.T);
    L.eq(veraDay.json.classId, "7b", "t80: a token belongs to its own class");
    L.eq(veraDay.json.classId, "7b", "t80: the 7b token is scoped to 7b");
    L.eq((await A.dev(s, veraKey.secret, "/api/v1/cells/" + (await A.devCell(s, secret, "Algebra")).cellId)).status, 404, "t80: a 7b token cannot read a 7a cell");
    L.eq((await A.dev(s, veraKey.secret, "/api/v1/cells/" + engB.cellId)).status, 404, "t80: another class's cell is not found");

    /* ---------------- transport and credential domains ---------------- */
    const foreign = await A.raw(s.port, "GET /api/v1/meta HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer " + secret + "\r\nConnection: close\r\n\r\n");
    L.eq(A.statusOf(foreign), 421, "t80: a foreign Host is refused");
    const abs = await A.raw(s.port, "GET http://evil.example/api/v1/meta HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer " + secret + "\r\nConnection: close\r\n\r\n");
    L.eq(A.statusOf(abs), 421, "t80: an absolute-form URI with a foreign Host is refused");
    L.eq((await L.req(s.base, "/api/v1/meta", { token: secret, headers: { origin: "https://evil.example" } })).status, 403, "t80: Origin is refused");
    L.eq((await L.req(s.base, "/api/v1/meta", { token: secret, headers: { "sec-fetch-site": "cross-site" } })).status, 403, "t80: Sec-Fetch-Site is refused");
    L.eq((await L.req(s.base, "/api/v1/meta?token=" + secret)).status, 400, "t80: a secret in the URL is refused");
    const plain = await A.raw(s.port, "POST /api/v1/proposals HTTP/1.1\r\nHost: 127.0.0.1:" + s.port + "\r\nAuthorization: Bearer " + secret + "\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
    L.eq(A.statusOf(plain), 415, "t80: a non-JSON body is refused");
    L.eq((await L.req(s.base, "/api/v1/proposals", { method: "POST", token: secret, body: { opId: "op_aaaaaaaa", cellId: "x", kind: "add", text: secret } })).status, 400, "t80: a token in a body is refused");
    L.eq((await L.req(s.base, "/api/whoami", { token: secret })).status, 401, "t80: the token cannot open a browser API");
    L.eq((await L.req(s.base, "/api/v1/meta", { token: anna.token })).status, 401, "t80: a session token cannot open the developer API");
    L.eq((await L.req(s.base, "/programs", { token: secret })).status, 401, "t80: the token cannot open the register page");

    /* ---------------- policy kill switch is operator, not pupil ---------------- */
    L.eq((await L.req(s.base, "/api/operator/dev-policy", { method: "POST", headers: { "x-operator-token": A.OP_TOKEN }, body: { enabled: false } })).status, 200, "t80: the operator can disable the API");
    L.eq((await A.dev(s, secret, "/api/v1/meta")).status, 503, "t80: a disabled API refuses tokens");
    L.eq((await L.req(s.base, "/api/v1/enroll", { method: "POST", body: { clientId: client.clientId, clientSecret: client.clientSecret, scopes: ["read"] } })).status, 503, "t80: ... and enrollment");
    L.eq((await A.opGet(s, "/api/operator/dev-policy")).status, 200, "t80: the operator can still reach policy while disabled");
    L.eq((await L.req(s.base, "/api/operator/dev-policy", { method: "POST", headers: { "x-operator-token": A.OP_TOKEN }, body: { enabled: true } })).status, 200, "t80: and re-enable it");
    L.eq((await A.dev(s, secret, "/api/v1/meta")).status, 200, "t80: the token works again");
  });
}
