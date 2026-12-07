using Npgsql.EntityFrameworkCore.PostgreSQL.Infrastructure;

namespace DmarcAnalyzer.Api.Data;

/// <summary>
/// The oldest PostgreSQL major this app supports, and the one place that tells
/// Npgsql about it.
/// <para>
/// The floor is 15 because the schema needs it: the digest-delivery idempotency
/// index is <c>NULLS NOT DISTINCT</c>, which PostgreSQL 14 rejects as a syntax
/// error. Every shipped topology runs a newer major; the floor is for operators
/// who bring their own database.
/// </para>
/// <para>
/// Npgsql generates SQL for a <em>target</em> server version, and newer providers
/// raise their default target (Npgsql 11 assumes 16). Pinning the target to the
/// floor keeps a provider upgrade from quietly emitting SQL that a supported server
/// cannot run. CI runs the integration suite against the floor as well as the
/// shipped major, so raising either is a deliberate change.
/// </para>
/// </summary>
public static class PostgresCompatibility
{
    /// <summary>The oldest supported PostgreSQL server version.</summary>
    public static readonly Version MinimumServerVersion = new(15, 0);

    /// <summary>Applies the app's Npgsql defaults; pass to every <c>UseNpgsql</c> call.</summary>
    public static NpgsqlDbContextOptionsBuilder Apply(NpgsqlDbContextOptionsBuilder npgsql)
        => npgsql.SetPostgresVersion(MinimumServerVersion);
}
