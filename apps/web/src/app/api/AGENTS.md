# HTTP routes

- Keep the handler thin: validate input, apply the owning [authorization
  wrapper](../../server/api/authz.ts), call the service, shape the response. Put durable logic in the
  service.
- [Library visibility](../../../../../docs/auth/visibility.md) distinguishes owner-strict writes from
  public projections and explicit copy-on-use. A public read does not confer write access.
- Use the [HTTP specifications](../../../../../docs/openapi/README.md) to locate contracts and source.
  Follow the [inspector mirror](../../../../../docs/character-chat/api.md#the-self-mirror) to its
  canonical implementation rather than duplicating logic in an alias.
- Worlds writes follow [simulation authorization](../../../../../docs/auth/simulation-authz.md). Keep more specific
  route guidance in scope.
