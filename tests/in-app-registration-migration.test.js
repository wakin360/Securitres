import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const migration = await readFile(
  new URL('../supabase/migrations/20261115000000_in_app_registration_authorization.sql', import.meta.url),
  'utf8',
);
const provisioningMigration = await readFile(
  new URL('../supabase/migrations/20261115100000_in_app_user_provisioning.sql', import.meta.url),
  'utf8',
);
const profileMigration = await readFile(
  new URL('../supabase/migrations/20261114194500_profile_loading_repair.sql', import.meta.url),
  'utf8',
);
const identityProvisioningMigration = await readFile(
  new URL('../supabase/migrations/20261205143610_registration_identity_provisioning.sql', import.meta.url),
  'utf8',
);
const legacyRegistrationCleanupMigration = await readFile(
  new URL('../supabase/migrations/20261205143857_revoke_legacy_registration_rpc.sql', import.meta.url),
  'utf8',
);
const identityServiceRoleCompatibilityMigration = await readFile(
  new URL('../supabase/migrations/20261205150857_registration_identity_service_role_key_compat.sql', import.meta.url),
  'utf8',
);

test('active Dean uniqueness is per program and preflights existing conflicts', () => {
  assert.match(migration, /GROUP BY program_id\s+HAVING count\(\*\) > 1/);
  assert.match(
    migration,
    /CREATE UNIQUE INDEX IF NOT EXISTS dean_program_assignments_one_active_per_program_uidx\s+ON public\.dean_program_assignments \(program_id\)\s+WHERE revoked_at IS NULL/,
  );
});

test('course ownership remains nullable until verified mappings are provided', () => {
  assert.match(migration, /ADD COLUMN IF NOT EXISTS program_id uuid;/);
  assert.match(migration, /REFERENCES public\.academic_programs \(id\)\s+ON DELETE RESTRICT/);
  assert.doesNotMatch(migration, /course_offerings\s+ALTER COLUMN program_id SET NOT NULL/i);
  assert.match(migration, /DO \$test101_program_mapping\$[\s\S]*?\$test101_program_mapping\$;/);
  assert.match(migration, /Nullable until every existing course offering has a verified manual mapping/);
});

test('TEST101 Section A maps only its program_id to the uniquely identified IT program', () => {
  const mappingStart = migration.indexOf('DO $test101_program_mapping$');
  const mappingEnd = migration.indexOf('$test101_program_mapping$;', mappingStart);
  assert.notEqual(mappingStart, -1);
  assert.notEqual(mappingEnd, -1);
  const mapping = migration.slice(mappingStart, mappingEnd);
  assert.match(mapping, /program\.canonical_name = 'BS Information Technology'/);
  assert.match(mapping, /program\.is_active IS TRUE/);
  assert.match(mapping, /v_program_count <> 1/);
  assert.match(mapping, /course\.course_code = 'TEST101'\s+AND course\.section = 'A'/);
  assert.match(mapping, /v_course_count <> 1/);
  assert.match(mapping, /v_existing_program_id IS DISTINCT FROM v_program_id/);
  assert.match(
    mapping,
    /UPDATE public\.course_offerings\s+SET program_id = v_program_id\s+WHERE id = v_course_id/,
  );
  assert.doesNotMatch(mapping, /SET\s+(?:course_code|course_name|section|professor_id)\s*=/);
  assert.doesNotMatch(mapping, /UPDATE public\.course_enrollments/);
});

test('Professor program grants preserve revocation history and are uniquely active per pair', () => {
  assert.match(migration, /CREATE TABLE public\.professor_program_assignments/);
  assert.match(
    migration,
    /CREATE UNIQUE INDEX professor_program_assignments_one_active_uidx\s+ON public\.professor_program_assignments \(professor_id, program_id\)\s+WHERE revoked_at IS NULL/,
  );
  assert.match(migration, /Professor program assignment history cannot be deleted/);
  assert.match(migration, /Professor assignment history is immutable except for revocation/);
});

test('authorization revocation serializes with in-flight registration and course changes', () => {
  assert.match(migration, /CREATE FUNCTION securitres_private\.lock_dean_program_authorizations/);
  assert.match(migration, /CREATE FUNCTION securitres_private\.lock_professor_program_authorizations/);
  assert.match(migration, /FOR SHARE OF assignment/);
  assert.match(migration, /FOR SHARE OF course/);
  assert.match(migration, /lock_dean_program_authorizations\(ARRAY\[v_program_id\]\)/);
  assert.match(migration, /lock_professor_program_authorizations\(p_professor_id, ARRAY\[v_program_id\]\)/);
});

test('privileged registration RPCs bind authorization to auth.uid and use hardened search paths', () => {
  for (const functionName of [
    'registration_options',
    'grant_professor_program_authorization',
    'revoke_professor_program_authorization',
    'create_course_offering_for_program',
    'assign_professor_to_course_offering',
  ]) {
    const functionStart = migration.indexOf(`CREATE FUNCTION public.${functionName}(`);
    assert.notEqual(functionStart, -1, `${functionName} should exist`);
    const functionBody = migration.slice(functionStart, migration.indexOf('$function$;', functionStart) + '$function$;'.length);
    assert.match(functionBody, /SECURITY DEFINER\s+SET search_path = ''/);
    assert.match(functionBody, /auth\.uid\(\)|current_profile_role/);
  }
  const enrollCoreStart = migration.indexOf(
    'CREATE FUNCTION securitres_private.enroll_student_in_assigned_courses_core(',
  );
  assert.notEqual(enrollCoreStart, -1, 'private enrollment helper should exist');
  const enrollCore = migration.slice(
    enrollCoreStart,
    migration.indexOf('$function$;', enrollCoreStart) + '$function$;'.length,
  );
  assert.match(enrollCore, /SECURITY DEFINER\s+SET search_path = ''/);
  assert.match(enrollCore, /auth\.uid\(\)|current_profile_role/);
  assert.match(
    migration,
    /REVOKE ALL ON FUNCTION securitres_private\.enroll_student_in_assigned_courses_core\(uuid, uuid\[\]\)\s+FROM PUBLIC, anon, authenticated, service_role;/,
  );
  assert.doesNotMatch(
    migration,
    /GRANT EXECUTE ON FUNCTION securitres_private\.enroll_student_in_assigned_courses_core/,
  );
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.grant_professor_program_authorization[\s\S]*FROM PUBLIC, anon, authenticated, service_role;\s+GRANT EXECUTE ON FUNCTION public\.grant_professor_program_authorization[\s\S]*TO authenticated;/);
});

test('course assignment and enrollment RPCs enforce their separate scopes', () => {
  const assignCourse = migration.slice(
    migration.indexOf('CREATE FUNCTION public.assign_professor_to_course_offering('),
    migration.indexOf('$function$;', migration.indexOf('CREATE FUNCTION public.assign_professor_to_course_offering(')),
  );
  assert.match(assignCourse, /can_dean_access_program\(v_program_id\)/);
  assert.match(assignCourse, /professor_program_assignments/);

  const enroll = migration.slice(
    migration.indexOf('CREATE FUNCTION securitres_private.enroll_student_in_assigned_courses_core('),
    migration.indexOf('$function$;', migration.indexOf('CREATE FUNCTION securitres_private.enroll_student_in_assigned_courses_core(')),
  );
  assert.match(enroll, /current_profile_role\(\)\) IS DISTINCT FROM 'professor'/);
  assert.match(enroll, /course\.professor_id <> \(SELECT auth\.uid\(\)\)/);
  assert.match(enroll, /can_professor_access_program\(course\.program_id\)/);
  assert.match(enroll, /lock_professor_program_authorizations\(\(SELECT auth\.uid\(\)\), v_program_ids\)/);
  assert.match(enroll, /FOR SHARE OF course/);
  assert.match(enroll, /WHERE id = p_student_id AND role = 'student'/);
  assert.match(enroll, /ON CONFLICT \(course_id, student_id\) DO NOTHING/);
  assert.doesNotMatch(enroll, /profiles[\s\S]*?SET program_id/);
});

test('registration authorization migration leaves letter, evidence, and contact policies untouched', () => {
  assert.doesNotMatch(migration, /DROP POLICY|CREATE POLICY|excuse_letters|excuse_evidence|excuse_letter_contacts|decide_excuse_letter/i);
});

test('provisioning requests are private and serialize concurrent requests by email', () => {
  assert.match(provisioningMigration, /CREATE TABLE public\.registration_requests/);
  assert.match(provisioningMigration, /ALTER TABLE public\.registration_requests ENABLE ROW LEVEL SECURITY/);
  assert.match(provisioningMigration, /REVOKE ALL PRIVILEGES ON TABLE public\.registration_requests\s+FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(
    provisioningMigration,
    /CREATE UNIQUE INDEX registration_requests_one_pending_email_uidx\s+ON public\.registration_requests \(pg_catalog\.lower\(target_email\)\)\s+WHERE state = 'pending'/,
  );
  assert.match(provisioningMigration, /ON CONFLICT \(pg_catalog\.lower\(target_email\)\) WHERE state = 'pending'/);
  assert.match(
    provisioningMigration,
    /CREATE FUNCTION public\.prepare_registration_request[\s\S]*?pg_advisory_xact_lock\(\s*pg_catalog\.hashtextextended\(v_email, 0\)\s*\)[\s\S]*?INSERT INTO public\.registration_requests/,
  );
  assert.match(
    provisioningMigration,
    /CREATE OR REPLACE FUNCTION public\.enroll_student_in_assigned_courses[\s\S]*?pg_advisory_xact_lock\(\s*pg_catalog\.hashtextextended\(v_email, 0\)\s*\)[\s\S]*?request\.state = 'pending'[\s\S]*?FOR UPDATE[\s\S]*?ERRCODE = '40901'[\s\S]*?securitres_private\.enroll_student_in_assigned_courses_core/,
  );
});

test('existing-account enrollment is guarded without exposing a completion bypass', () => {
  const wrapperStart = provisioningMigration.indexOf(
    'CREATE OR REPLACE FUNCTION public.enroll_student_in_assigned_courses(',
  );
  assert.notEqual(wrapperStart, -1);
  const wrapper = provisioningMigration.slice(
    wrapperStart,
    provisioningMigration.indexOf('$function$;', wrapperStart),
  );
  assert.match(wrapper, /p_student_id uuid,\s+p_course_ids uuid\[\]/);
  assert.doesNotMatch(wrapper, /p_request_id|p_allow_pending/i);
  assert.match(wrapper, /FROM auth\.users AS auth_user/);
  assert.match(wrapper, /profile\.id = p_student_id[\s\S]*profile\.role = 'student'/);
  assert.match(wrapper, /request\.target_email = v_email[\s\S]*request\.state = 'pending'/);
  assert.match(
    provisioningMigration,
    /REVOKE ALL ON FUNCTION public\.enroll_student_in_assigned_courses\(uuid, uuid\[\]\)\s+FROM PUBLIC, anon, authenticated, service_role;\s+GRANT EXECUTE ON FUNCTION public\.enroll_student_in_assigned_courses\(uuid, uuid\[\]\)\s+TO authenticated;/,
  );
});

test('registration completion matches Auth identity and recovers only accounts carrying the pending request marker', () => {
  const completion = provisioningMigration.slice(
    provisioningMigration.indexOf('CREATE FUNCTION public.complete_registration_request('),
    provisioningMigration.indexOf('$function$;', provisioningMigration.indexOf('CREATE FUNCTION public.complete_registration_request(')),
  );
  assert.match(completion, /FROM auth\.users AS auth_user/);
  assert.match(completion, /lower\(pg_catalog\.btrim\(v_auth_email\)\) <> v_request\.target_email/);
  assert.match(completion, /raw_user_meta_data/);
  assert.match(completion, /registration_request_id/);
  assert.match(completion, /is_valid_phase1_envelope\(p_full_name_envelope\)/);
  assert.match(completion, /plaintextType' IS DISTINCT FROM 'string'/);
  assert.match(completion, /UPDATE public\.profiles\s+SET role = 'professor'/);
  assert.match(completion, /SET program_id = v_request\.home_program_id/);
  assert.match(completion, /v_profile_program_id IS NOT NULL[\s\S]*?p_full_name_envelope IS NULL/);
  assert.match(
    completion,
    /securitres_private\.enroll_student_in_assigned_courses_core\(\s*p_auth_user_id,\s*v_request\.course_ids\s*\)/,
  );
});

test('new Professor and Student profiles store names using the encrypted-only representation', () => {
  const completion = provisioningMigration.slice(
    provisioningMigration.indexOf('CREATE FUNCTION public.complete_registration_request('),
    provisioningMigration.indexOf('$function$;', provisioningMigration.indexOf('CREATE FUNCTION public.complete_registration_request(')),
  );
  assert.match(profileMigration, /ALTER COLUMN full_name DROP NOT NULL/);
  assert.match(profileMigration, /CHECK \(full_name IS NOT NULL OR full_name_envelope IS NOT NULL\)/);
  assert.match(
    completion,
    /SET role = 'professor',\s+full_name = NULL,\s+full_name_envelope = p_full_name_envelope/,
  );
  assert.match(
    completion,
    /SET program_id = v_request\.home_program_id,\s+full_name = NULL,\s+full_name_envelope = p_full_name_envelope/,
  );
  assert.doesNotMatch(completion, /full_name\s*=\s*''/);
});

test('existing Student enrollment does not rewrite home program or constrain course program to home program', () => {
  const completion = provisioningMigration.slice(
    provisioningMigration.indexOf('CREATE FUNCTION public.complete_registration_request('),
    provisioningMigration.indexOf('$function$;', provisioningMigration.indexOf('CREATE FUNCTION public.complete_registration_request(')),
  );
  const markerIndex = completion.indexOf("IF v_user_metadata ->> 'registration_request_id' = p_request_id::text THEN");
  const homeProgramUpdateIndex = completion.indexOf('SET program_id = v_request.home_program_id');
  assert.ok(markerIndex >= 0);
  assert.ok(markerIndex < homeProgramUpdateIndex);
  assert.doesNotMatch(completion, /course\.program_id\s*=\s*v_request\.home_program_id/);
  assert.match(
    completion,
    /securitres_private\.enroll_student_in_assigned_courses_core\(\s*p_auth_user_id,\s*v_request\.course_ids\s*\)/,
  );
});

test('provisioning RPCs are caller-authenticated and not callable by service_role', () => {
  for (const functionName of [
    'prepare_registration_request',
    'complete_registration_request',
    'cancel_registration_request',
    'is_registration_request_pending_for_caller',
  ]) {
    const functionStart = provisioningMigration.indexOf(`CREATE FUNCTION public.${functionName}(`);
    assert.notEqual(functionStart, -1, `${functionName} should exist`);
    const grantStart = provisioningMigration.indexOf(`REVOKE ALL ON FUNCTION public.${functionName}`, functionStart);
    const functionGrant = provisioningMigration.slice(grantStart, provisioningMigration.indexOf(';', grantStart) + 1);
    assert.match(functionGrant, /FROM PUBLIC, anon, authenticated, service_role/);
    assert.match(functionGrant, /REVOKE ALL/);
  }
  assert.match(provisioningMigration, /auth\.uid\(\)/);
});

test('identity completion is server-only and binds its authorization context to the authenticated actor', () => {
  const functionStart = identityProvisioningMigration.indexOf(
    'CREATE FUNCTION public.complete_registration_request_with_identity(',
  );
  const functionEnd = identityProvisioningMigration.indexOf('$function$;', functionStart);
  const body = identityProvisioningMigration.slice(functionStart, functionEnd);
  assert.match(body, /p_actor_id uuid/);
  assert.doesNotMatch(body, /auth\.role\(\)/);
  assert.match(body, /set_config\('request\.jwt\.claim\.sub', p_actor_id::text, true\)/);
  assert.match(body, /set_config\('request\.jwt\.claim\.role', 'authenticated', true\)/);
  assert.match(body, /request\.requested_by = \(SELECT auth\.uid\(\)\)/);
  assert.match(
    identityProvisioningMigration,
    /REVOKE ALL ON FUNCTION public\.complete_registration_request_with_identity\([\s\S]*?FROM PUBLIC, anon, authenticated, service_role;\s+GRANT EXECUTE ON FUNCTION public\.complete_registration_request_with_identity\([\s\S]*?TO service_role;/,
  );
  assert.doesNotMatch(
    identityProvisioningMigration,
    /GRANT EXECUTE ON FUNCTION public\.complete_registration_request_with_identity\([\s\S]*?TO authenticated;/,
  );
  assert.doesNotMatch(
    identityProvisioningMigration,
    /REVOKE ALL ON FUNCTION public\.complete_registration_request\(uuid, uuid, jsonb\)/,
  );
  assert.match(
    legacyRegistrationCleanupMigration,
    /REVOKE ALL ON FUNCTION public\.complete_registration_request\(uuid, uuid, jsonb\)\s+FROM PUBLIC, anon, authenticated, service_role;/,
  );
  assert.match(identityServiceRoleCompatibilityMigration, /pg_catalog\.pg_get_functiondef/);
  assert.match(identityServiceRoleCompatibilityMigration, /REVOKE ALL ON FUNCTION public\.complete_registration_request_with_identity/);
  assert.match(identityServiceRoleCompatibilityMigration, /TO service_role;/);
});
