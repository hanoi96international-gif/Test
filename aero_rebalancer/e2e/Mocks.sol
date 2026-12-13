// SPDX-License-Identifier: MIT
pragma solidity =0.7.6;
pragma abicoder v2;

import '@openzeppelin/contracts/token/ERC20/ERC20.sol';

contract TestToken is ERC20 {
  constructor(string memory name, string memory symbol, uint8 decimals_) ERC20(name, symbol) {
    _setupDecimals(decimals_);
  }

  function mint(address to, uint256 amount) external {
    _mint(to, amount);
  }
}

/// Minimal stand-in for Aero's FactoryRegistry (only what pools, gauges and the Metaquoter read).
contract MockFactoryRegistry {
  mapping(address => address) public targetToFactory;
  mapping(address => address) public targetFactoryToGaugeFactory;
  mapping(address => address) public targetToGauge;

  function registerFactories(address gaugeFactory, address targetFactory) external {
    targetFactoryToGaugeFactory[targetFactory] = gaugeFactory;
  }

  function registerTarget(address target) external {
    targetToFactory[target] = msg.sender;
  }

  function setGauge(address target, address gauge) external {
    targetToGauge[target] = gauge;
  }

  function isTargetFactoryApproved(address) external pure returns (bool) {
    return true;
  }

  function emissionCap(address) external pure returns (uint128) {
    return type(uint128).max;
  }
}

/// Minimal stand-in for Aero's LeafVoter: emissions grow linearly with time and are paid in a test token.
contract MockLeafVoter {
  TestToken public immutable rewardToken;
  uint256 public immutable ratePerSecond;
  uint256 public immutable start;

  constructor(TestToken _rewardToken, uint256 _ratePerSecond) {
    rewardToken = _rewardToken;
    ratePerSecond = _ratePerSecond;
    start = block.timestamp;
  }

  function settleGauge(address) external view returns (uint256) {
    return (block.timestamp - start) * ratePerSecond;
  }

  function projectedCumulativeRewardShare(address) external view returns (uint256) {
    return (block.timestamp - start) * ratePerSecond;
  }

  function mintEmissions(address[] calldata recipients, uint128[] calldata amounts) external {
    for (uint256 i = 0; i < recipients.length; i++) rewardToken.mint(recipients[i], amounts[i]);
  }

  function forfeitEmissions(uint128) external {}

  function isActivated(address) external pure returns (bool) {
    return true;
  }

  function hasRole(bytes32, address) external pure returns (bool) {
    return false;
  }
}

contract MockVotingRewardsFactory {
  function createRewards(address, address[] memory) external view returns (address) {
    return address(this);
  }
}
