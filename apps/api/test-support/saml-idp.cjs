'use strict';
// Batch2-A seg2 W3 test support: a minimal test IdP. It builds SAML 2.0
// Responses and signs the Assertion with the API package's own SAML
// dependency (@node-saml/node-saml -> xml-crypto), so the regression
// suite needs no extra packages. Test use only; never loaded by the API.
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { inflateRawSync } = require('node:zlib');
const { signXml } = require('@node-saml/node-saml/lib/xml');

const FORMATS = {
  emailAddress: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
  persistent: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
  unspecified: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
};

/** Self-signed RSA-2048 signing pair for one test IdP (openssl CLI). */
function createIdpKeyPair(name = 'test-idp', days = 30) {
  const dir = mkdtempSync(join(tmpdir(), 'saml-idp-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', String(days),
      '-subj', `/CN=${name}`, '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
    return { privateKey: readFileSync(join(dir, 'key.pem'), 'utf8'), certificate: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const id = () => '_' + randomBytes(16).toString('hex');
const iso = (ms) => new Date(ms).toISOString();

/**
 * Response XML. Every field is overridable so each validation can be
 * broken on its own; `omit*` flags drop an attribute entirely.
 */
function buildResponseXml(o) {
  const now = o.now ?? Date.now();
  const notOnOrAfter = iso(o.notOnOrAfterMs ?? now + 5 * 60_000);
  const issueInstant = iso(o.issueInstantMs ?? now);
  const inResponseTo = o.omitInResponseTo ? '' : ` InResponseTo="${escape(o.inResponseTo)}"`;
  const destination = o.omitDestination ? '' : ` Destination="${escape(o.destination)}"`;
  const format = o.nameIdFormat === null ? '' : ` Format="${escape(o.nameIdFormat ?? FORMATS.emailAddress)}"`;
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"`
    + ` ID="${id()}" Version="2.0" IssueInstant="${issueInstant}"${destination}${inResponseTo}>`
    + `<saml:Issuer>${escape(o.issuer)}</saml:Issuer>`
    + `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id()}" Version="2.0" IssueInstant="${issueInstant}">`
    + `<saml:Issuer>${escape(o.assertionIssuer ?? o.issuer)}</saml:Issuer>`
    + `<saml:Subject><saml:NameID${format}>${o.rawNameId ?? escape(o.nameId)}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">`
    + `<saml:SubjectConfirmationData${inResponseTo} NotOnOrAfter="${notOnOrAfter}" Recipient="${escape(o.recipient)}"/>`
    + `</saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso((o.issueInstantMs ?? now) - 60_000)}" NotOnOrAfter="${notOnOrAfter}">`
    + `<saml:AudienceRestriction><saml:Audience>${escape(o.audience)}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${issueInstant}" SessionIndex="${id()}"><saml:AuthnContext>`
    + `<saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef>`
    + `</saml:AuthnContext></saml:AuthnStatement></saml:Assertion></samlp:Response>`;
}

/** Signs the Assertion (enveloped, RSA-SHA256) with the given key pair. */
function signAssertion(xml, keyPair) {
  return signXml(xml, "//*[local-name(.)='Assertion']",
    { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' },
    { privateKey: keyPair.privateKey, publicCert: keyPair.certificate, signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256' });
}

/** Base64 SAMLResponse form value, signed by keyPair. */
function buildResponse(options, keyPair) {
  return Buffer.from(signAssertion(buildResponseXml(options), keyPair), 'utf8').toString('base64');
}

/** An XXE probe: DOCTYPE with an external entity pulled into the NameID. */
function xxeResponse(options) {
  const body = buildResponseXml({ ...options, rawNameId: '&xxe;' });
  const xml = '<?xml version="1.0"?><!DOCTYPE samlp:Response [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>' + body;
  return Buffer.from(xml, 'utf8').toString('base64');
}

/** Decodes the HTTP-Redirect AuthnRequest the SP produced. */
function decodeAuthnRequest(location) {
  const url = new URL(location);
  const xml = inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest'), 'base64')).toString('utf8');
  return { url, xml, id: /\sID="([^"]+)"/.exec(xml)?.[1], relayState: url.searchParams.get('RelayState') };
}

module.exports = { FORMATS, buildResponse, buildResponseXml, createIdpKeyPair, decodeAuthnRequest, signAssertion, xxeResponse };
