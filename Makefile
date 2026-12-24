# BLOOD_QUERY_V2_COLD keeps a rebuild from reusing old code (https://github.com/anomalyco/blood/issues/2519).
# BLOOD_CPU=generic keeps the program working on older processors.
export BLOOD_QUERY_V2_COLD = 1
export BLOOD_CPU = generic

.PHONY: build check test e2e

build:
	mkdir -p build
	blood build -o build/chonk

check:
	blood check
	blood lint

test:
	blood test

e2e: build
	node --test e2e/*.test.ts
