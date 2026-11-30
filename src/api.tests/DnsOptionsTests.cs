using System.Net;
using DmarcAnalyzer.Api.Application.Analytics;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Xunit;

namespace DmarcAnalyzer.Api.Tests;

public sealed class DnsOptionsTests
{
    [Theory]
    [InlineData("1.1.1.1", "1.1.1.1:53")]
    [InlineData(" 9.9.9.9 ", "9.9.9.9:53")]
    [InlineData("10.0.0.53:5353", "10.0.0.53:5353")]
    [InlineData("2606:4700:4700::1111", "[2606:4700:4700::1111]:53")]
    [InlineData("[2606:4700:4700::1111]:5353", "[2606:4700:4700::1111]:5353")]
    public void ParseServers_AcceptsAddressesWithOptionalPort(string entry, string expected)
    {
        var servers = DnsOptions.ParseServers([entry], out var invalid);

        Assert.Empty(invalid);
        Assert.Equal(IPEndPoint.Parse(expected), Assert.Single(servers));
    }

    [Fact]
    public void ParseServers_RejectsHostnamesRatherThanDroppingThem()
    {
        var servers = DnsOptions.ParseServers(["1.1.1.1", "dns.google", "not an address"], out var invalid);

        Assert.Single(servers);
        Assert.Equal(["dns.google", "not an address"], invalid);
    }

    [Fact]
    public void ParseServers_SkipsBlankEntries()
    {
        var servers = DnsOptions.ParseServers(["", "  "], out var invalid);

        Assert.Empty(servers);
        Assert.Empty(invalid);
    }

    [Fact]
    public void Validator_FailsNamingTheVariableAndTheBadEntry()
    {
        var result = new DnsOptionsValidator().Validate(null, new DnsOptions { Servers = ["dns.google"] });

        Assert.True(result.Failed);
        Assert.Contains("Dns__Servers", result.FailureMessage);
        Assert.Contains("'dns.google'", result.FailureMessage);
    }

    [Fact]
    public void Validator_AcceptsTheDefault()
        => Assert.True(new DnsOptionsValidator().Validate(null, new DnsOptions()).Succeeded);

    [Fact]
    public void Provider_RefusesAnInvalidEntryEvenWithoutTheValidator()
        => Assert.Throws<OptionsValidationException>(() => new DnsClientProvider(
            Options.Create(new DnsOptions { Servers = ["dns.google"] }),
            NullLogger<DnsClientProvider>.Instance));

    [Fact]
    public void Provider_PointsBothClientsAtTheConfiguredServers()
    {
        var provider = new DnsClientProvider(
            Options.Create(new DnsOptions { Servers = ["1.1.1.1", "10.0.0.53:5353"] }),
            NullLogger<DnsClientProvider>.Instance);

        var expected = new[] { IPEndPoint.Parse("1.1.1.1:53"), IPEndPoint.Parse("10.0.0.53:5353") };
        foreach (var client in new[] { provider.Resolver, provider.Discovery })
        {
            var servers = ((DnsClient.LookupClient)client).NameServers
                .Select(s => new IPEndPoint(IPAddress.Parse(s.Address), s.Port));
            Assert.Equal(expected, servers);
        }
    }
}
