# BLOOD_QUERY_V2_COLD keeps a rebuild from reusing old code (https://github.com/anomalyco/blood/issues/2519).
# BLOOD_CPU=generic keeps the program working on older processors.
export BLOOD_QUERY_V2_COLD = 1
export BLOOD_CPU = generic

# Blood finds musl on Debian and Ubuntu, but not where Arch puts it.
ifneq ($(wildcard /usr/lib/musl/lib/libc.a),)
export BLOOD_MUSL_SYSROOT ?= /usr/lib/musl
endif

.PHONY: build check test e2e

build:
	mkdir -p build
	blood build --target $(shell uname -m)-unknown-linux-musl -o build/chonk

check:
	blood check
	blood lint

test:
	blood test src

e2e: build
	blood test --timeout 120 e2e
