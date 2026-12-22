// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.9.0;

contract TestERC20 {
    string public constant name = "Test USD Coin";
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;

    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient_balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

contract RevertingToken {
    string public constant name = "Reverting Token";
    string public constant symbol = "RVT";
    uint8 public constant decimals = 6;

    mapping(address => uint256) public balanceOf;

    event Transfer(address indexed from, address indexed to, uint256 value);

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address, uint256) external pure returns (bool) {
        revert("transfer_reverted");
    }
}

contract EmitThenRevertCaller {
    function transferThenRevert(address token, address to, uint256 amount) external {
        require(TestERC20(token).transfer(to, amount), "transfer_failed");
        revert("reverted_after_transfer_log");
    }

    function sendEthThenRevert(address payable to) external payable {
        (bool ok,) = to.call{value: msg.value}("");
        require(ok, "eth_send_failed");
        revert("reverted_after_eth_send");
    }
}

contract EthForwarder {
    function forward(address payable to) external payable {
        (bool ok,) = to.call{value: msg.value}("");
        require(ok, "forward_failed");
    }
}

contract MiniEntryPoint4337 {
    struct UserOp {
        address sender;
        address target;
        uint256 value;
        bytes callData;
        bool revertAfter;
    }

    event UserOperationEvent(
        bytes32 indexed userOpHash,
        address indexed sender,
        address indexed paymaster,
        uint256 nonce,
        bool success,
        uint256 actualGasCost,
        uint256 actualGasUsed
    );

    function handleOps(UserOp[] calldata ops) external payable {
        for (uint256 i = 0; i < ops.length; i++) {
            UserOp calldata op = ops[i];
            bool ok = false;
            try this.executeUserOp{value: op.value}(op.target, op.callData, op.revertAfter) {
                ok = true;
            } catch {
                ok = false;
            }
            bytes32 opHash = keccak256(abi.encode(op.sender, op.target, op.value, i));
            emit UserOperationEvent(opHash, op.sender, address(0), i, ok, 0, 0);
        }
    }

    function executeUserOp(address target, bytes calldata callData, bool revertAfter) external payable {
        require(msg.sender == address(this), "only_self");
        (bool ok,) = target.call{value: msg.value}(callData);
        require(ok, "inner_call_failed");
        if (revertAfter) {
            revert("userop_reverted");
        }
    }
}

contract Batch7702Delegate {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    function executeBatch(Call[] calldata calls) external payable {
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata c = calls[i];
            (bool ok,) = c.target.call{value: c.value}(c.data);
            require(ok, "batch_call_failed");
        }
    }

    receive() external payable {}
}

contract MiniMultiSend {
    function multiSend(bytes memory transactions) external payable {
        assembly {
            let length := mload(transactions)
            let i := 0x20
            for {} lt(i, length) {} {
                let operation := shr(0xf8, mload(add(transactions, i)))
                let to := shr(0x60, mload(add(transactions, add(i, 0x01))))
                let value := mload(add(transactions, add(i, 0x15)))
                let dataLength := mload(add(transactions, add(i, 0x35)))
                let data := add(transactions, add(i, 0x55))
                let success := 0
                switch operation
                case 0 { success := call(gas(), to, value, data, dataLength, 0, 0) }
                case 1 { success := delegatecall(gas(), to, data, dataLength, 0, 0) }
                if eq(success, 0) { revert(0, 0) }
                i := add(i, add(0x55, dataLength))
            }
        }
    }
}

contract MiniSafe {
    function execDelegateCall(address target, bytes calldata data) external payable {
        (bool ok,) = target.delegatecall(data);
        require(ok, "safe_delegatecall_failed");
    }

    receive() external payable {}
}

contract AcceptEthImpl {
    receive() external payable {}
}

contract RejectEthDestination {
    receive() external payable {
        revert("reject_native_eth");
    }

    fallback() external payable {
        revert("reject_native_eth");
    }
}

contract UpgradeableDestinationProxy {
    address public implementation;

    constructor(address initialImpl) {
        implementation = initialImpl;
    }

    function upgrade(address newImpl) external {
        implementation = newImpl;
    }

    function _delegate() internal {
        address impl = implementation;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let result := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch result
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    receive() external payable {
        _delegate();
    }

    fallback() external payable {
        _delegate();
    }
}
