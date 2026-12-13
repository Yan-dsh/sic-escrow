// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test-only 6-decimal token that can block a recipient, used to reproduce a USDC blocklist.
/// @dev No value, no owner, no supply cap. Not for any deployment that holds real funds.
contract BlocklistUSDC is ERC20 {
    mapping(address account => bool blocked) public blocked;

    event Blocked(address indexed account, bool blocked);

    constructor() ERC20("Blocklist USDC (SIC test)", "bUSDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address account, bool next) external {
        blocked[account] = next;
        emit Blocked(account, next);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (to != address(0) && blocked[to]) revert("blocked recipient");
        super._update(from, to, value);
    }
}
