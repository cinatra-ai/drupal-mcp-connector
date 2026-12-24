<?php

/**
 * @file
 * Generic dev-content seeder for the local Cinatra dev Drupal.
 *
 * Run via `drush php:script` from entrypoint.sh once the site is installed and
 * the article/page content types exist. Reads the generic, fictional content
 * manifest (seed-content.json, bind-mounted into the container) and seeds it
 * idempotently so a fresh dev Drupal is never empty. A manifest that cannot be
 * used throws before anything is written.
 *
 * Idempotency mirrors the cinatra.devFixtures philosophy: CREATE if absent,
 * REPLACE only while still fixture-owned (live checksum == stored checksum) and
 * the manifest content changed, SKIP if the user edited or deleted the node.
 * Provenance lives in Drupal state under `cinatra_dev_fixtures.nodes`, and each
 * node is saved together with its provenance or not at all.
 *
 * Dev-only. Safe to re-run.
 */

// Classes are fully-qualified inline (no top-level `use`) so this stays robust
// when included by `drush php:script` across Drush versions.

const STATE_NS = 'cinatra_dev_fixtures';

function cinatra_seed_log(string $msg): void {
  // Mirror the entrypoint's log prefix so output is grep-able in compose logs.
  fwrite(STDERR, "[cinatra-drupal:seed] {$msg}\n");
}

/**
 * Checksum of the currently persisted values of a node: every field that
 * cinatra_seed_apply() writes, so an edit of any of them is seen. It is taken
 * after a save, so any Drupal-side normalization is baked in and a later user
 * edit is the only thing that makes it diverge.
 */
function cinatra_seed_entity_checksum(\Drupal\node\NodeInterface $entity): string {
  $body = $entity->get('body');
  return hash('sha256', json_encode([
    'type' => $entity->bundle(),
    'title' => (string) $entity->label(),
    'status' => $entity->isPublished(),
    'body' => (string) $body->value,
    'summary' => (string) $body->summary,
    'format' => (string) $body->format,
  ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
}

/** Read the bind-mounted manifest; throws unless every part that is used is there. */
function cinatra_seed_load_manifest(): array {
  $path = getenv('CINATRA_DEV_CONTENT_JSON') ?: '/opt/cinatra-dev-content/seed-content.json';
  if (!is_file($path)) {
    throw new \RuntimeException("manifest not found at {$path}");
  }
  $data = json_decode((string) file_get_contents($path), TRUE);
  if (!is_array($data)) {
    throw new \RuntimeException('manifest is not a valid JSON object');
  }
  if (!is_int($data['version'] ?? NULL) || $data['version'] < 1) {
    throw new \RuntimeException('manifest: `version` must be a whole number from 1');
  }
  $nodes = $data['drupal']['nodes'] ?? NULL;
  if (!is_array($nodes) || $nodes === [] || !array_is_list($nodes)) {
    throw new \RuntimeException('manifest: `drupal.nodes` must be a list with at least one item');
  }
  $seen = [];
  foreach ($nodes as $i => $node) {
    foreach (['fixtureId', 'type', 'title', 'body'] as $key) {
      if (!is_array($node) || !is_string($node[$key] ?? NULL) || trim($node[$key]) === '') {
        throw new \RuntimeException("manifest: item {$i} needs a text in `{$key}`");
      }
    }
    if (!is_string($node['summary'] ?? '') || !is_bool($node['status'] ?? TRUE)) {
      throw new \RuntimeException("manifest: item {$i} has a `summary` that is no text or a `status` that is not true or false");
    }
    if (isset($seen[$node['fixtureId']])) {
      throw new \RuntimeException("manifest: `fixtureId` {$node['fixtureId']} is used twice");
    }
    $seen[$node['fixtureId']] = TRUE;
    if (\Drupal\node\Entity\NodeType::load($node['type']) === NULL) {
      throw new \RuntimeException("manifest: item {$i} has the unknown content type {$node['type']}");
    }
  }
  return $data;
}

/** Apply manifest fields onto a (new or loaded) node entity. */
function cinatra_seed_apply(\Drupal\node\NodeInterface $entity, array $node): void {
  $entity->set('title', $node['title']);
  $entity->set('status', $node['status'] ?? TRUE);
  $entity->set('body', [
    'value' => $node['body'],
    'summary' => $node['summary'] ?? '',
    'format' => 'basic_html',
  ]);
}

/**
 * Save a node and its provenance in one database transaction, so that a failure
 * at any point leaves neither a node without provenance nor the reverse.
 *
 * Provenance carries the PERSISTED checksum (for user-edit detection) and a
 * `rev` equal to the manifest version (bumping the version re-applies content).
 */
function cinatra_seed_save(\Drupal\node\NodeInterface $entity, array $node, int $version): void {
  $transaction = \Drupal::database()->startTransaction();
  try {
    cinatra_seed_apply($entity, $node);
    $entity->save();
    $provenance = cinatra_seed_provenance();
    $provenance[$node['fixtureId']] = [
      'nid' => (int) $entity->id(),
      'checksum' => cinatra_seed_entity_checksum($entity),
      'rev' => $version,
    ];
    \Drupal::state()->set(STATE_NS . '.nodes', $provenance);
  }
  catch (\Throwable $e) {
    $transaction->rollBack();
    throw $e;
  }
  // The transaction commits when the variable goes out of scope.
}

/** What earlier starts recorded; throws if it is unreadable, since "nothing" would add every node again. */
function cinatra_seed_provenance(): array {
  $provenance = \Drupal::state()->get(STATE_NS . '.nodes', []);
  if (!is_array($provenance)) {
    throw new \RuntimeException('the record of the demo content in Drupal state ' . STATE_NS . '.nodes is damaged');
  }
  return $provenance;
}

/** Seed (create/replace/skip) one fixture node. Returns the action taken. */
function cinatra_seed_node(array $node, int $version): string {
  $entry = cinatra_seed_provenance()[$node['fixtureId']] ?? NULL;

  // No provenance yet → CREATE.
  if ($entry === NULL) {
    cinatra_seed_save(\Drupal\node\Entity\Node::create(['type' => $node['type']]), $node, $version);
    return 'created';
  }

  $storage = \Drupal::entityTypeManager()->getStorage('node');
  /** @var \Drupal\node\NodeInterface|null $entity */
  $entity = $storage->load($entry['nid'] ?? 0);
  if ($entity === NULL) {
    // User deleted the seeded node — respect that, never recreate.
    return 'skipped-deleted';
  }

  // User edited the node since we last seeded it → leave it alone. A draft
  // revision on top of the published one is an edit too: a replacement would
  // put a newer revision over it.
  if (cinatra_seed_entity_checksum($entity) !== ($entry['checksum'] ?? NULL)
    || (int) $storage->getLatestRevisionId($entity->id()) !== (int) $entity->getRevisionId()) {
    return 'skipped-user-edited';
  }
  // Still fixture-owned but the manifest version has not advanced → nothing to do.
  if ($version <= (int) ($entry['rev'] ?? 0)) {
    return 'skipped-current';
  }
  // Manifest version advanced and still fixture-owned → REPLACE.
  cinatra_seed_save($entity, $node, $version);
  return 'replaced';
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

$manifest = cinatra_seed_load_manifest();
$counts = ['created' => 0, 'replaced' => 0, 'skipped' => 0];
foreach ($manifest['drupal']['nodes'] as $node) {
  $counts[explode('-', cinatra_seed_node($node, $manifest['version']))[0]]++;
}
cinatra_seed_log(sprintf(
  'nodes: created=%d replaced=%d skipped=%d',
  $counts['created'],
  $counts['replaced'],
  $counts['skipped'],
));
