import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidRoomExpiryInput, roomFormValues, utcExpiryFromForm, type RoomEditableConfiguration } from "../src/components/chat-rooms/form-utils";

const configuration: RoomEditableConfiguration = {
  name: "Exact expiry", description: null, subject: null, educationLevel: null,
  visibility: "private", audience: "adults", postingMode: "all_members", maxMembers: 30,
  rules: null, expiresAt: "2027-03-28T01:30:42.123456Z",
};

test("unchanged native UTC expiry display retains all six stored fractional digits", () => {
  const values = roomFormValues(configuration, { defaultCapacity: 30, expiryPrecision: "milliseconds" });
  assert.equal(values.expiresAt, "2027-03-28T01:30:42.123");
  assert.equal(utcExpiryFromForm(values.expiresAt, { displayed: values.expiresAt, canonical: configuration.expiresAt }), configuration.expiresAt);
});

test("edited UTC expiry preserves seconds and milliseconds independently of local DST", () => {
  assert.equal(utcExpiryFromForm("2027-03-28T01:30:42.456"), "2027-03-28T01:30:42.456Z");
  assert.equal(utcExpiryFromForm("2027-10-31T01:30:42"), "2027-10-31T01:30:42Z");
  assert.equal(utcExpiryFromForm("2027-03-28T01:30"), "2027-03-28T01:30:00Z");
  assert.equal(utcExpiryFromForm(""), null);
});

test("UTC input validation rejects invalid calendar values and ambiguous local formats", () => {
  for (const value of ["2027-02-30T12:00", "2027-13-01T12:00", "2027-03-28T25:00", "28/03/2027 01:30", "2027-03-28T01:30+01:00"]) {
    assert.equal(isValidRoomExpiryInput(value), false, value);
  }
  assert.equal(isValidRoomExpiryInput("2027-03-28T01:30:42.456"), true);
  assert.equal(isValidRoomExpiryInput("2027-10-31T01:30"), true);
});
